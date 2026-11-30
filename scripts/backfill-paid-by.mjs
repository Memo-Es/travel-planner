// One-off cleanup: before the Paid by field existed (or when an AI
// assistant was asked who covered a cost and had nowhere structured to put
// it - the MCP server never sets paidById, see src/app/mcp/route.ts), the
// answer sometimes ended up as prose instead: an expense titled "Hotel -
// paid by Memo", or a plan's own Notes saying "Sofia paid for this". Those
// read fine but don't feed the balances Finances computes, which only ever
// reads the structured paidById field.
//
// This finds that pattern, per team, and - matched only against that
// team's own real members' names - sets paidById and strips the phrase
// from wherever it was written. It is read-only (dry run) unless --apply
// is passed, and never overwrites an expense that already has a payer.
//
// Usage:
//   node scripts/backfill-paid-by.mjs            # report only, writes nothing
//   node scripts/backfill-paid-by.mjs --apply     # applies the changes it found
//
// Run with DATABASE_URL pointing at the database you mean to fix - this
// reads whatever .env/.env.local already sets, the same as any other
// script here.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");

// "paid by NAME" / "NAME paid" / Spanish "pagó por NAME" / "NAME pagó".
// A name is one or two words - this is matched against a real person's
// name afterward, so a false hit here (e.g. "paid by card") just fails to
// resolve to anyone and is skipped rather than acted on.
const NAME = "([A-Za-zÀ-ÖØ-öø-ÿ'’.-]+(?:\\s+[A-Za-zÀ-ÖØ-öø-ÿ'’.-]+)?)";
const PATTERNS = [
  // "paid by X" / "pagado por X": the phrase is self-contained, usually
  // trailing or set off by its own punctuation, so it's safe to strip.
  { re: new RegExp(`\\bpaid\\s+by[:\\s]+${NAME}`, "i"), strippable: true },
  { re: new RegExp(`\\bpag(?:ó|o)\\s+por[:\\s]+${NAME}`, "i"), strippable: true },
  // "X paid" / "X pagó": X is resolved to set the payer, but the phrase
  // can sit in the middle of a real sentence ("Memo paid for this one,
  // bring the QR code"), where removing just these two words leaves a
  // mangled fragment. Safer to use it for resolution only and leave the
  // text exactly as written.
  { re: new RegExp(`\\b${NAME}\\s+paid\\b`, "i"), strippable: false },
  { re: new RegExp(`\\b${NAME}\\s+pag(?:ó|o)\\b`, "i"), strippable: false },
];

/** The first match across all patterns, with the span to strip (the whole
 * matched phrase, not just the captured name - "paid by Memo" goes, not
 * just "Memo") when that phrase is safe to remove on its own. Null if
 * nothing matches. */
function findMention(text) {
  for (const { re, strippable } of PATTERNS) {
    const m = text.match(re);
    if (m) return { name: m[1].trim(), phrase: strippable ? m[0] : null };
  }
  return null;
}

/** Resolves a captured name against this team's own members: an exact
 * full-name match wins outright; otherwise a first-name match only counts
 * when exactly one member has that first name. Anything else (no match,
 * or two members sharing a first name) returns null - ambiguous is left
 * alone rather than guessed at. */
function resolveMember(name, members) {
  const needle = name.toLowerCase();
  const full = members.find((m) => m.name.toLowerCase() === needle);
  if (full) return full;
  const firstNameMatches = members.filter(
    (m) => m.name.toLowerCase().split(/\s+/)[0] === needle,
  );
  return firstNameMatches.length === 1 ? firstNameMatches[0] : null;
}

function stripPhrase(text, phrase) {
  // Also absorbs one leading separator (" - ", ", ", " (", etc.) so
  // "Hotel - paid by Memo" becomes "Hotel", not "Hotel -".
  const withLeadIn = new RegExp(
    `\\s*[-–—,(]?\\s*${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\)?`,
    "i",
  );
  return text.replace(withLeadIn, "").trim();
}

async function main() {
  const teams = await prisma.team.findMany({
    select: {
      id: true,
      name: true,
      memberships: { select: { user: { select: { id: true, name: true } } } },
    },
  });

  let proposed = 0;
  let ambiguous = 0;

  for (const team of teams) {
    const members = team.memberships.map((m) => m.user);
    if (members.length === 0) continue;

    // Expense titles: "Hotel - paid by Memo", paidById still unset.
    const expenses = await prisma.expense.findMany({
      where: { trip: { teamId: team.id }, paidById: null },
      select: { id: true, title: true },
    });
    for (const expense of expenses) {
      const mention = findMention(expense.title);
      if (!mention) continue;
      const member = resolveMember(mention.name, members);
      if (!member) {
        ambiguous++;
        console.log(
          `[skip, ambiguous] team "${team.name}" expense "${expense.title}": found "${mention.name}", no single matching member`,
        );
        continue;
      }
      proposed++;
      const newTitle = mention.phrase
        ? stripPhrase(expense.title, mention.phrase) || expense.title
        : expense.title;
      console.log(
        `[expense] team "${team.name}": "${expense.title}" -> title "${newTitle}", paid by ${member.name}`,
      );
      if (APPLY) {
        await prisma.expense.update({
          where: { id: expense.id },
          data: { title: newTitle, paidById: member.id },
        });
      }
    }

    // Plan notes: "Sofia paid for this", feeding any of that plan's own
    // expenses that are still unpaid-by. A plan with no expense on it has
    // nothing to backfill, so its notes are left alone - there's nowhere
    // structured for the answer to go yet.
    const items = await prisma.tripItem.findMany({
      where: { trip: { teamId: team.id }, notes: { not: null } },
      select: {
        id: true,
        title: true,
        notes: true,
        expenses: { where: { paidById: null }, select: { id: true, title: true } },
      },
    });
    for (const item of items) {
      if (!item.notes || item.expenses.length === 0) continue;
      const mention = findMention(item.notes);
      if (!mention) continue;
      const member = resolveMember(mention.name, members);
      if (!member) {
        ambiguous++;
        console.log(
          `[skip, ambiguous] team "${team.name}" plan "${item.title}" notes: found "${mention.name}", no single matching member`,
        );
        continue;
      }
      proposed += item.expenses.length;
      const newNotes = mention.phrase
        ? stripPhrase(item.notes, mention.phrase)
        : item.notes;
      console.log(
        `[plan] team "${team.name}" "${item.title}": notes "${item.notes}" -> "${newNotes || "(cleared)"}", paid by ${member.name} on ${item.expenses.length} expense(s): ${item.expenses.map((e) => e.title).join(", ")}`,
      );
      if (APPLY) {
        await prisma.$transaction([
          prisma.tripItem.update({
            where: { id: item.id },
            data: { notes: newNotes || null },
          }),
          ...item.expenses.map((e) =>
            prisma.expense.update({
              where: { id: e.id },
              data: { paidById: member.id },
            }),
          ),
        ]);
      }
    }
  }

  console.log(
    `\n${proposed} change(s) ${APPLY ? "applied" : "found (dry run - pass --apply to write them)"}, ${ambiguous} skipped as ambiguous.`,
  );
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
