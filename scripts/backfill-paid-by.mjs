// One-off cleanup: before the Paid by field existed, or before the MCP server
// could set it (see src/app/mcp/route.ts), an AI assistant that was told who
// covered a cost had nowhere structured to put it, and the answer ended up as
// prose instead: a plan titled "Dinner - EUR 71 (paid by Max)", an expense
// called "Desayuno, pagado por Max", or a note saying "Paid by Memo. Split 3
// ways". Those read fine but feed nothing, because the balances Finances
// computes only ever read the structured paidById field.
//
// This finds expenses with no payer, looks for who the text says paid, and
// sets paidById. It never changes any text, so every title and note stays
// exactly as written. It only acts on a clear answer:
//   - the name has to match one of that team's own members (full name, a
//     first name no one else shares, or an --alias you pass);
//   - everything the text says has to agree on one person. A note that names
//     two payers ("bag paid by Max, booking paid by Guillermo") is reported
//     and left for a person to decide;
//   - a plan's notes only count when the plan has one expense without a
//     payer, since with several there is no telling which one the note is
//     about;
//   - an expense that already has a payer is never touched.
//
// Usage:
//   node scripts/backfill-paid-by.mjs                      # report only, writes nothing
//   node scripts/backfill-paid-by.mjs --apply              # writes what it found
//   node scripts/backfill-paid-by.mjs --alias Rosario=Ro   # "Rosario" in a text means the member called Ro
//
// --alias can be repeated. The right side is a member's name as it appears in
// the team (full name, or a first name no one else shares). Run it with
// DATABASE_URL pointing at the database you mean to fix, the same as any
// other script here, and read the dry run before passing --apply.
import { pathToFileURL } from "node:url";

// "paid by X", "pagado por X", "pagados por X", "pagada por X".
const BY_CUE = /\b(?:paid\s+by|pagad[oa]s?\s+por|pag[óo]\s+por)\b[:\s]*/giu;
// "pagó X", "lo pago X" (Spanish, no "por").
const SPANISH_VERB_CUE = /\bpag[óo]\s+(?!por\b)/giu;
// "X paid", "X pagó": the name comes before the cue.
const AFTER_NAME_CUE = /\b(?:paid|pag[óo])\b/giu;

const isLetter = (ch) => !!ch && /\p{L}/u.test(ch);

/** Every way this text can name a member, longest first, as
 * { text, member } with text lower case. Full names and aliases always count;
 * a first name only counts when exactly one member has it. */
export function nameKeys(members, aliases = []) {
  const keys = [];
  for (const m of members) {
    const full = m.name.trim().toLowerCase();
    if (full) keys.push({ text: full, member: m });
    const first = full.split(/\s+/)[0];
    const sharing = members.filter(
      (o) => o.name.trim().toLowerCase().split(/\s+/)[0] === first,
    );
    if (first && first !== full && sharing.length === 1) {
      keys.push({ text: first, member: m });
    }
  }
  for (const [alias, target] of aliases) {
    const member = resolveName(target, members);
    if (member) keys.push({ text: alias.trim().toLowerCase(), member });
  }
  return keys.sort((a, b) => b.text.length - a.text.length);
}

/** The member whose full name, or unique first name, is exactly this. */
function resolveName(name, members) {
  const needle = name.trim().toLowerCase();
  const full = members.find((m) => m.name.trim().toLowerCase() === needle);
  if (full) return full;
  const first = members.filter(
    (m) => m.name.trim().toLowerCase().split(/\s+/)[0] === needle,
  );
  return first.length === 1 ? first[0] : null;
}

/** The member the text starts with, as a whole word, or null. */
function memberAtStart(text, keys) {
  const lower = text.toLowerCase();
  for (const k of keys) {
    if (lower.startsWith(k.text) && !isLetter(lower[k.text.length])) {
      return k.member;
    }
  }
  return null;
}

/** The member the text ends with, as a whole word, or null. */
function memberAtEnd(text, keys) {
  const lower = text.toLowerCase().replace(/\s+$/, "");
  for (const k of keys) {
    if (lower.endsWith(k.text) && !isLetter(lower[lower.length - k.text.length - 1])) {
      return k.member;
    }
  }
  return null;
}

/** Who this text says paid. Returns
 *   { members: Map(id -> member), unclear: [snippet, ...], quotes: [snippet, ...] }
 * `members` holds each distinct member a cue pointed at; `unclear` holds cues
 * that clearly name someone ("paid by Guillermo ...") who is not a member, so
 * the caller can refuse to guess. A cue followed by a lower case word ("paid
 * by card", "pago con tarjeta") names no one and is ignored. */
export function payersIn(text, members, aliases = []) {
  const keys = nameKeys(members, aliases);
  const found = new Map();
  const unclear = [];
  const quotes = [];
  const snippet = (from, to) =>
    text.slice(Math.max(0, from - 30), Math.min(text.length, to + 40)).replace(/\s+/g, " ").trim();

  const after = (re) => {
    for (const m of text.matchAll(re)) {
      const start = m.index + m[0].length;
      const rest = text.slice(start);
      const member = memberAtStart(rest, keys);
      if (member) {
        found.set(member.id, member);
        quotes.push(snippet(m.index, start + 20));
      } else if (/^\p{Lu}/u.test(rest)) {
        unclear.push(snippet(m.index, start + 30));
      }
    }
  };
  after(BY_CUE);
  after(SPANISH_VERB_CUE);

  for (const m of text.matchAll(AFTER_NAME_CUE)) {
    // "paid by X" and "pagó por X" were handled above; here the name leads.
    const rest = text.slice(m.index + m[0].length);
    if (/^\s*(?:by|por)\b/i.test(rest)) continue;
    const member = memberAtEnd(text.slice(0, m.index), keys);
    if (member) {
      found.set(member.id, member);
      quotes.push(snippet(m.index - 20, m.index + m[0].length));
    }
  }
  return { members: found, unclear, quotes };
}

/** Decides one expense. `sources` is a list of { label, text } to read, in the
 * order they should be reported. Returns { member, evidence } when every
 * source that names a payer agrees, { skip: reason } when it must be left to
 * a person, or null when nothing says who paid. */
export function decide(sources, members, aliases = []) {
  const payers = new Map();
  const evidence = [];
  const unclear = [];
  for (const { label, text } of sources) {
    if (!text) continue;
    const r = payersIn(text, members, aliases);
    for (const [id, m] of r.members) payers.set(id, m);
    for (const q of r.quotes) evidence.push(`${label}: "${q}"`);
    for (const u of r.unclear) unclear.push(`${label}: "${u}"`);
  }
  if (payers.size === 0 && unclear.length === 0) return null;
  if (payers.size > 1) {
    return {
      skip: `names more than one payer (${[...payers.values()].map((m) => m.name).join(", ")}): ${evidence.join(" | ")}`,
    };
  }
  if (unclear.length > 0) {
    return {
      skip: `names someone who isn't a member${payers.size ? ` alongside ${[...payers.values()][0].name}` : ""} (pass --alias if it is one): ${[...evidence, ...unclear].join(" | ")}`,
    };
  }
  return { member: [...payers.values()][0], evidence };
}

function parseAliases(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i] === "--alias" ? argv[i + 1] : argv[i].startsWith("--alias=") ? argv[i].slice(8) : null;
    if (raw === null) continue;
    const eq = raw.indexOf("=");
    if (eq < 1) throw new Error(`--alias wants Name=Member, got "${raw}"`);
    out.push([raw.slice(0, eq), raw.slice(eq + 1)]);
  }
  return out;
}

async function main() {
  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient();
  const APPLY = process.argv.includes("--apply");
  const aliases = parseAliases(process.argv.slice(2));

  const teams = await prisma.team.findMany({
    select: {
      id: true,
      name: true,
      memberships: { select: { user: { select: { id: true, name: true } } } },
    },
  });

  let applied = 0;
  let skipped = 0;
  let untouched = 0;

  for (const team of teams) {
    const members = team.memberships.map((m) => m.user);
    if (members.length === 0) continue;

    const expenses = await prisma.expense.findMany({
      where: { trip: { teamId: team.id }, paidById: null },
      select: {
        id: true,
        title: true,
        amount: true,
        itemId: true,
        item: { select: { title: true, notes: true } },
        trip: { select: { label: true } },
      },
      orderBy: [{ tripId: "asc" }, { order: "asc" }],
    });
    // A plan's own title and notes only say something about its expense when
    // it has just the one without a payer.
    const perItem = new Map();
    for (const e of expenses) {
      if (e.itemId) perItem.set(e.itemId, (perItem.get(e.itemId) ?? 0) + 1);
    }

    for (const e of expenses) {
      const alone = !e.itemId || perItem.get(e.itemId) === 1;
      const sources = [{ label: "expense title", text: e.title }];
      if (e.item && alone) {
        sources.push({ label: "plan title", text: e.item.title });
        sources.push({ label: "plan notes", text: e.item.notes });
      }
      const result = decide(sources, members, aliases);
      const where = `[${team.name} / ${e.trip.label}] "${e.item?.title ?? e.title}" ${e.amount}`;
      if (!result) {
        untouched++;
        continue;
      }
      if (result.skip) {
        skipped++;
        console.log(`[skip] ${where}\n       ${result.skip}`);
        continue;
      }
      applied++;
      console.log(
        `[${APPLY ? "set" : "would set"}] ${where} -> paid by ${result.member.name}\n       ${result.evidence.join(" | ")}`,
      );
      if (APPLY) {
        // Only while it is still unset, so a payer someone picks in the app
        // while this runs is never written over.
        await prisma.expense.updateMany({
          where: { id: e.id, paidById: null },
          data: { paidById: result.member.id },
        });
      }
    }
  }

  console.log(
    `\n${applied} expense(s) ${APPLY ? "updated" : "would be updated (dry run, pass --apply to write them)"}, ` +
      `${skipped} left for a person to decide, ${untouched} with no clear payer named.`,
  );
  await prisma.$disconnect();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
