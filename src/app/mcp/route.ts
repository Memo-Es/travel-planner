import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { revalidatePath } from "next/cache";
import { z, ZodError } from "zod";
import { prisma } from "@/lib/prisma";
import { lookupDestinationPhoto } from "@/lib/photo";
import { removeFile } from "@/lib/storage";
import {
  CORS_HEADERS,
  MCP_PATH,
  originOf,
  verifyAccessToken,
} from "@/lib/oauth";
import { checkPlace, resolvePlacesKey } from "@/lib/places";
import { recordCheckPlace } from "@/lib/places-usage";
import {
  addExpenseRecord,
  addItemToStop,
  colorSchema,
  dateStringSchema,
  deleteExpenseRecord,
  expenseAccess,
  itemAccess,
  moveItemToDay,
  resolvePayer,
  setAttendance,
  setPlanCost,
  stopAccess,
  stopLabelSchema,
  teamAccess,
  timeStringSchema,
  toItemData,
  updateExpenseRecord,
} from "@/lib/planner";

// The MCP server: what Claude, ChatGPT and any other MCP client talk to once
// someone has connected it with their account (see lib/oauth.ts). Stateless,
// so every request builds its own server and nothing is kept between them,
// which is what a serverless function needs.

export const dynamic = "force-dynamic";

const INSTRUCTIONS = `Travel Planner holds trips that people plan together.

A trip (for example "Europe 2026") has stops: a place with a first and last day, like "Barcelona, 10 to 13 Nov". Each stop has plans in three sections: stay (where they sleep), transport (flights, trains, transfers) and activities. A plan has a title and can have a day within its stop, a local start time and - alongside it - a finish time, a real place (check_place first, then pass what it returned as location and location_url), a cost in the trip's currency, a link and a short note. People on the trip sign up for the plans they're going to, so a group can split up; set_going signs up the person you're helping, never anyone else.

A plan's cost is one or more expenses, each with an amount and who paid it, which is what Finances splits and settles up from. Give who paid as paid_by on add_plan, update_plan, add_expense or update_expense, using a name from the trip's people, or "me" for the person you're helping. Only set it when you were told who paid, and leave it out rather than guess. Never write who paid into a plan's title or note (e.g. "paid by Memo"): Finances ignores text, so it would not count. A note is for what the cost or plan actually is - a confirmation, a reminder, what it needs. A plan's cost on add_plan and update_plan is its first expense; use add_expense for a second one on the same plan (the taxi to a museum), or for a cost that belongs to the stop and no plan (a tip, a shared snack). get_trips lists each plan's expenses and each stop's loose ones with their ids. Change one with update_expense, and only delete one with delete_expense when the person asks.

Start with get_trips to see what exists and get ids. When asked to plan something, add stops and plans rather than replacing what is there, keep a plan's day inside its stop's dates (change the stop's dates first if needed), and only delete a plan when the person asks for it. Dates are YYYY-MM-DD and times are 24 hour HH:mm, local to the place.

check_place looks up a real place by name (include the city, e.g. "Disfrutar, Barcelona") and returns whether it's actually open, its phone number, rating and a booking hint - real facts, not a guess, so use it before holding or recommending somewhere rather than trusting what you already think you know about it. This server still can't check a specific table or time slot, or book anything itself. If you have your own way to do that (browsing, a connector), use it, and the usual rule changes by whether it costs money. For something free to hold - a restaurant table, a museum slot, anything with no deposit or card required - go ahead and secure it once you've confirmed it's actually available, then record it here with add_plan or update_plan (title, the real time, its link, and a note with the confirmation or what it needs); a popular table can be gone by the time you'd ask, so confirming and holding it is the useful thing to do, not a question to raise first. The moment payment is involved - a deposit, a card on file, a non-refundable fare - stop and tell the person what you found instead of completing it, and recording an option you haven't booked as a note on the plan is often the more honest result than marking it Scheduled.`;

const SECTIONS = {
  stay: "STAY",
  transport: "TRANSPORT",
  activity: "ACTIVITIES",
} as const;
const SECTION_NAMES = {
  STAY: "stay",
  TRANSPORT: "transport",
  ACTIVITIES: "activity",
} as const;

const day = (d: Date) => d.toISOString().slice(0, 10);

const expenseOut = (e: {
  id: string;
  title: string;
  amount: number;
  paidBy: { name: string } | null;
}) => ({
  expense_id: e.id,
  title: e.title,
  amount: e.amount,
  paid_by: e.paidBy?.name ?? null,
});

const PAID_BY_HELP =
  'Who paid, as named in the trip\'s people, or "me" for the person you\'re helping. Only when you were told; leave it out rather than guess';

function result(message: string, data?: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text:
          data === undefined
            ? message
            : `${message}\n\n${JSON.stringify(data, null, 2)}`,
      },
    ],
  };
}

/** Runs a tool, turning validation and access errors into a plain message
 * the model can act on instead of a stack trace. */
function tool<A>(fn: (args: A) => Promise<ReturnType<typeof result>>) {
  return async (args: A) => {
    try {
      return await fn(args);
    } catch (error) {
      const message =
        error instanceof ZodError
          ? error.issues
              .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
              .join("; ")
          : error instanceof Error
            ? error.message
            : "Something went wrong";
      return { ...result(message), isError: true };
    }
  };
}

function inStop(
  date: string | null,
  stop: { start: Date; end: Date; label: string },
) {
  if (date && (date < day(stop.start) || date > day(stop.end))) {
    throw new Error(
      `${date} is outside ${stop.label} (${day(stop.start)} to ${day(stop.end)}). Use a day of the stop, or change the stop's dates with update_stop first.`,
    );
  }
}

function buildServer(userId: string) {
  const server = new McpServer(
    { name: "travel-planner", title: "Travel Planner", version: "1.0.0" },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool(
    "get_trips",
    {
      title: "Get trips",
      description:
        "Lists the trips this person is part of, each with its currency, its people and its stops in order, and each stop's plans by section with their ids, days, start and end times, locations, costs, links and who's going. Each plan lists its expenses (amount and who paid) and each stop lists its loose expenses. Pass trip_id to get one trip.",
      inputSchema: {
        trip_id: z.string().optional().describe("Only this trip"),
      },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ trip_id }: { trip_id?: string }) => {
      const memberships = await prisma.membership.findMany({
        where: { userId, ...(trip_id ? { teamId: trip_id } : {}) },
        orderBy: { createdAt: "asc" },
        include: {
          team: {
            include: {
              memberships: {
                orderBy: { createdAt: "asc" },
                select: { user: { select: { id: true, name: true } } },
              },
              trips: {
                orderBy: { order: "asc" },
                include: {
                  items: {
                    orderBy: { order: "asc" },
                    include: {
                      _count: { select: { attachments: true } },
                      attendees: {
                        orderBy: { createdAt: "asc" },
                        select: { user: { select: { name: true } } },
                      },
                      expenses: {
                        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
                        select: {
                          id: true,
                          title: true,
                          amount: true,
                          paidBy: { select: { name: true } },
                        },
                      },
                    },
                  },
                  expenses: {
                    where: { itemId: null },
                    orderBy: [{ order: "asc" }, { createdAt: "asc" }],
                    select: {
                      id: true,
                      title: true,
                      amount: true,
                      paidBy: { select: { name: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (trip_id && memberships.length === 0) {
        throw new Error(
          "No trip with that id, or this person isn't part of it",
        );
      }
      const trips = memberships.map(({ team }) => ({
        trip_id: team.id,
        name: team.name,
        currency: team.currency,
        people: team.memberships.map((m) =>
          m.user.id === userId ? `${m.user.name} (you)` : m.user.name,
        ),
        stops: team.trips.map((stop) => ({
          stop_id: stop.id,
          name: stop.label,
          start: day(stop.start),
          end: day(stop.end),
          color: stop.color,
          loose_expenses: stop.expenses.map(expenseOut),
          plans: stop.items.map((item) => ({
            plan_id: item.id,
            section: SECTION_NAMES[item.section],
            title: item.title,
            date: item.date ? day(item.date) : null,
            time: item.time,
            end_time: item.endTime,
            location: item.location,
            location_url: item.locationUrl,
            // The plan's total, for the common "this plan cost X"; the
            // expenses behind it are listed below.
            cost: item.expenses.length
              ? item.expenses.reduce((sum, e) => sum + e.amount, 0)
              : null,
            expenses: item.expenses.map(expenseOut),
            link: item.url || null,
            notes: item.notes,
            attachments: item._count.attachments,
            going: item.attendees.map((a) => a.user.name),
          })),
        })),
      }));
      return result(
        trips.length === 1 ? "1 trip" : `${trips.length} trips`,
        trips,
      );
    }),
  );

  server.registerTool(
    "add_stop",
    {
      title: "Add a stop",
      description:
        "Adds a stop to a trip: a place with a first and last day. It goes after the trip's other stops.",
      inputSchema: {
        trip_id: z.string(),
        name: z.string().describe('The place, e.g. "Lisbon"'),
        start: z.string().describe("First day, YYYY-MM-DD"),
        end: z.string().describe("Last day, YYYY-MM-DD"),
        color: colorSchema.optional().describe("Defaults to the first color"),
      },
    },
    tool(
      async (args: {
        trip_id: string;
        name: string;
        start: string;
        end: string;
        color?: string;
      }) => {
        await teamAccess(userId, args.trip_id);
        const label = stopLabelSchema.parse(args.name);
        const start = dateStringSchema.parse(args.start);
        const end = dateStringSchema.parse(args.end);
        if (end < start) throw new Error("end can't be before start");
        const count = await prisma.trip.count({
          where: { teamId: args.trip_id },
        });
        const stop = await prisma.trip.create({
          data: {
            teamId: args.trip_id,
            label,
            start: new Date(start),
            end: new Date(end),
            color: args.color ? colorSchema.parse(args.color) : null,
            photoUrl: await lookupDestinationPhoto(label),
            order: count,
          },
        });
        revalidatePath("/");
        return result(`Added ${label}`, { stop_id: stop.id });
      },
    ),
  );

  server.registerTool(
    "update_stop",
    {
      title: "Change a stop",
      description:
        "Renames a stop or changes its days or color. Leave out what stays the same. Plans on days that fall outside the new dates move to the stop's No day yet list.",
      inputSchema: {
        stop_id: z.string(),
        name: z.string().optional(),
        start: z.string().optional().describe("YYYY-MM-DD"),
        end: z.string().optional().describe("YYYY-MM-DD"),
        color: colorSchema.optional(),
      },
      annotations: { idempotentHint: true },
    },
    tool(
      async (args: {
        stop_id: string;
        name?: string;
        start?: string;
        end?: string;
        color?: string;
      }) => {
        const stop = await stopAccess(userId, args.stop_id);
        const start = dateStringSchema.parse(args.start ?? day(stop.start));
        const end = dateStringSchema.parse(args.end ?? day(stop.end));
        if (end < start) throw new Error("end can't be before start");
        const label =
          args.name === undefined
            ? stop.label
            : stopLabelSchema.parse(args.name);
        await prisma.trip.update({
          where: { id: stop.id },
          data: {
            label,
            start: new Date(start),
            end: new Date(end),
            ...(args.color ? { color: colorSchema.parse(args.color) } : {}),
            ...(label !== stop.label
              ? { photoUrl: await lookupDestinationPhoto(label) }
              : {}),
          },
        });
        revalidatePath("/");
        return result(`Updated ${label}`);
      },
    ),
  );

  server.registerTool(
    "add_plan",
    {
      title: "Add a plan",
      description:
        "Adds a plan to a stop: somewhere to stay, a way to get there or around, or an activity. Give it a day within the stop when it has one.",
      inputSchema: {
        stop_id: z.string(),
        section: z.enum(["stay", "transport", "activity"]),
        title: z
          .string()
          .describe('e.g. "Sagrada Familia" or "Train to Porto"'),
        date: z.string().optional().describe("Day within the stop, YYYY-MM-DD"),
        time: z
          .string()
          .optional()
          .describe("Local start time, HH:mm, needs a date"),
        end_time: z
          .string()
          .optional()
          .describe("Local finish time, HH:mm, needs a start time"),
        location: z
          .string()
          .optional()
          .describe(
            "A real place's name and address - check_place first and pass what it returned, rather than typing one from memory",
          ),
        location_url: z
          .string()
          .optional()
          .describe("Its maps_link from check_place, needs a location"),
        cost: z.number().optional().describe("In the trip's currency"),
        paid_by: z.string().optional().describe(`${PAID_BY_HELP}. Needs a cost`),
        link: z.string().optional().describe("Booking or info page, http(s)"),
        notes: z
          .string()
          .optional()
          .describe(
            "A short note, e.g. booking details or a reminder - never who paid, which goes in paid_by",
          ),
      },
    },
    tool(
      async (args: {
        stop_id: string;
        section: keyof typeof SECTIONS;
        title: string;
        date?: string;
        time?: string;
        end_time?: string;
        location?: string;
        location_url?: string;
        cost?: number;
        paid_by?: string;
        link?: string;
        notes?: string;
      }) => {
        const stop = await stopAccess(userId, args.stop_id);
        inStop(args.date ?? null, stop);
        if (args.paid_by && args.cost === undefined)
          throw new Error("Who paid needs a cost");
        // Resolved before anything is written, so a name that isn't on the
        // trip leaves no half-added plan behind.
        const paidById = args.paid_by
          ? await resolvePayer(stop.teamId, userId, args.paid_by)
          : undefined;
        if (args.time && !args.date) throw new Error("A time needs a date");
        if (args.end_time && !args.time)
          throw new Error("An end time needs a start time");
        if (args.location_url && !args.location)
          throw new Error("A location link needs a location");
        const id = await addItemToStop(stop.id, SECTIONS[args.section], {
          title: args.title,
          url: args.link ?? "",
          date: args.date ?? null,
          time: args.time ?? null,
          endTime: args.end_time ?? null,
          location: args.location ?? null,
          locationUrl: args.location_url ?? null,
          notes: args.notes ?? null,
        });
        if (args.cost !== undefined) {
          await setPlanCost(stop.id, id, args.title, args.cost ?? null, paidById);
        }
        revalidatePath("/");
        return result(`Added ${args.title.trim()} to ${stop.label}`, {
          plan_id: id,
        });
      },
    ),
  );

  server.registerTool(
    "update_plan",
    {
      title: "Change a plan",
      description:
        "Changes a plan's title, day, time, end time, location, cost, who paid it or link. The cost and who paid are its first expense; use update_expense for another one. Leave out what stays the same, and pass null to clear a day, time, end time, location, cost, who paid or link.",
      inputSchema: {
        plan_id: z.string(),
        title: z.string().optional(),
        date: dateStringSchema.nullable().optional(),
        time: timeStringSchema.nullable().optional(),
        end_time: timeStringSchema.nullable().optional(),
        location: z
          .string()
          .nullable()
          .optional()
          .describe(
            "A real place's name and address - check_place first and pass what it returned",
          ),
        location_url: z
          .string()
          .nullable()
          .optional()
          .describe("Its maps_link from check_place, needs a location"),
        cost: z.number().nullable().optional(),
        paid_by: z
          .string()
          .nullable()
          .optional()
          .describe(`${PAID_BY_HELP}. Null clears it`),
        link: z.string().nullable().optional(),
        notes: z
          .string()
          .nullable()
          .optional()
          .describe("Pass null to clear it - never who paid, which goes in paid_by"),
      },
      annotations: { idempotentHint: true },
    },
    tool(
      async (args: {
        plan_id: string;
        title?: string;
        date?: string | null;
        time?: string | null;
        end_time?: string | null;
        location?: string | null;
        location_url?: string | null;
        cost?: number | null;
        paid_by?: string | null;
        link?: string | null;
        notes?: string | null;
      }) => {
        const item = await itemAccess(userId, args.plan_id);
        // Checked up front so a bad name or a plan with no cost writes nothing.
        const paidById =
          args.paid_by === undefined
            ? undefined
            : args.paid_by === null
              ? null
              : await resolvePayer(item.trip.teamId, userId, args.paid_by);
        const firstExpense =
          paidById !== undefined && args.cost === undefined
            ? await prisma.expense.findFirst({
                where: { itemId: item.id },
                orderBy: [{ order: "asc" }, { createdAt: "asc" }],
                select: { id: true },
              })
            : null;
        if (paidById !== undefined && args.cost === undefined && !firstExpense)
          throw new Error(
            "This plan has no cost yet. Give a cost along with who paid.",
          );
        const date =
          args.date === undefined
            ? item.date
              ? day(item.date)
              : null
            : args.date;
        inStop(date, item.trip);
        const time = args.time === undefined ? item.time : args.time;
        if (args.time && !date) throw new Error("A time needs a date");
        const endTime =
          args.end_time === undefined ? item.endTime : args.end_time;
        if (endTime && !time) throw new Error("An end time needs a start time");
        const location =
          args.location === undefined ? item.location : args.location;
        const locationUrl =
          args.location_url === undefined
            ? item.locationUrl
            : args.location_url;
        if (locationUrl && !location)
          throw new Error("A location link needs a location");
        const title = args.title ?? item.title;
        const data = toItemData({
          title,
          url: args.link === undefined ? item.url : (args.link ?? ""),
          date,
          time,
          endTime,
          location,
          locationUrl,
          notes: args.notes === undefined ? item.notes : args.notes,
        });
        await prisma.tripItem.update({ where: { id: item.id }, data });
        if (args.cost !== undefined) {
          await setPlanCost(item.tripId, item.id, title, args.cost, paidById);
        } else if (firstExpense) {
          await prisma.expense.update({
            where: { id: firstExpense.id },
            data: { paidById },
          });
        }
        revalidatePath("/");
        return result(`Updated ${data.title}`);
      },
    ),
  );

  server.registerTool(
    "move_plan",
    {
      title: "Move a plan to another day",
      description:
        "Moves a plan to another day of its stop, keeping its time, or to no day with date null, which also clears the time.",
      inputSchema: {
        plan_id: z.string(),
        date: dateStringSchema
          .nullable()
          .describe("Day within the stop, YYYY-MM-DD, or null"),
      },
      annotations: { idempotentHint: true },
    },
    tool(
      async ({ plan_id, date }: { plan_id: string; date: string | null }) => {
        const item = await itemAccess(userId, plan_id);
        inStop(date, item.trip);
        await moveItemToDay(item.id, date);
        revalidatePath("/");
        return result(`Moved ${item.title} to ${date ?? "no day"}`);
      },
    ),
  );

  server.registerTool(
    "set_going",
    {
      title: "Sign up for a plan",
      description:
        "Signs this person up for a plan, so the group sees they're going, or takes them off it with going false. It only ever changes this person's own sign up.",
      inputSchema: {
        plan_id: z.string(),
        going: z.boolean(),
      },
      annotations: { idempotentHint: true },
    },
    tool(async ({ plan_id, going }: { plan_id: string; going: boolean }) => {
      const item = await itemAccess(userId, plan_id);
      await setAttendance(userId, item.id, going);
      revalidatePath("/");
      return result(
        going ? `Going to ${item.title}` : `Not going to ${item.title}`,
      );
    }),
  );

  server.registerTool(
    "check_place",
    {
      title: "Check a real place",
      description:
        "Looks up a real place by name (put the city or area in the query, e.g. \"Disfrutar, Barcelona\") and returns up to 3 matches, each with whether it's open right now, its hours, phone number, rating, price level and a hint on how to book it. Use this before telling someone a place is open, holding a reservation, or recommending somewhere, rather than relying on what you already know about it, since that can be wrong or out of date. Needs trip_id, so it can use that trip's own Places key - there's no shared one. If the trip hasn't set one (Trip settings has a Place lookups section for it), says so plainly instead of guessing. Each trip gets 1,000 free lookups a month from Google; once a response says it's getting close to that, mention it to the person rather than keep calling quietly.",
      inputSchema: {
        query: z
          .string()
          .describe(
            'The place and its city or area, e.g. "Disfrutar, Barcelona"',
          ),
        trip_id: z.string().describe("The trip whose own Places key to use"),
      },
      annotations: { readOnlyHint: true },
    },
    tool(async ({ query, trip_id }: { query: string; trip_id: string }) => {
      const team = await teamAccess(userId, trip_id);
      const apiKey = resolvePlacesKey(team);
      const places = await checkPlace(query, apiKey);
      if (places === null) {
        return {
          ...result(
            "This trip hasn't set a Google Places API key, so real places can't be looked up for it yet. There's no shared default - add one in Trip settings under Place lookups. Say so rather than guessing.",
          ),
          isError: true,
        };
      }
      const { message, data } = await recordCheckPlace(team.id, query, places);
      return result(message, data);
    }),
  );

  server.registerTool(
    "add_expense",
    {
      title: "Add an expense",
      description:
        "Adds a cost to a stop: on a plan when plan_id is given (a taxi to a museum is a second expense on the museum's plan), or on the stop itself with no plan (a tip, a shared snack). The amount is in the trip's currency. Say who paid with paid_by when you were told.",
      inputSchema: {
        stop_id: z.string(),
        title: z.string().describe('What it was for, e.g. "Taxi to the museum"'),
        amount: z.number().describe("In the trip's currency, more than 0"),
        plan_id: z
          .string()
          .optional()
          .describe("The plan it was for, on this stop. Leave out for a cost on the stop itself"),
        paid_by: z.string().optional().describe(PAID_BY_HELP),
      },
    },
    tool(
      async (args: {
        stop_id: string;
        title: string;
        amount: number;
        plan_id?: string;
        paid_by?: string;
      }) => {
        const stop = await stopAccess(userId, args.stop_id);
        if (args.plan_id) {
          const plan = await itemAccess(userId, args.plan_id);
          if (plan.tripId !== stop.id)
            throw new Error(`That plan isn't on ${stop.label}.`);
        }
        const paidById = args.paid_by
          ? await resolvePayer(stop.teamId, userId, args.paid_by)
          : undefined;
        const id = await addExpenseRecord(
          stop.teamId,
          stop.id,
          args.plan_id ?? null,
          { title: args.title, amount: args.amount, paidById },
        );
        revalidatePath("/");
        return result(`Added ${args.title.trim()} to ${stop.label}`, {
          expense_id: id,
        });
      },
    ),
  );

  server.registerTool(
    "update_expense",
    {
      title: "Change an expense",
      description:
        "Changes an expense's name, amount, who paid it, or which plan it is on. Leave out what stays the same. Pass paid_by null to clear who paid, and plan_id null to make it a cost on the stop itself. Get expense ids from get_trips.",
      inputSchema: {
        expense_id: z.string(),
        title: z.string().optional(),
        amount: z.number().optional().describe("In the trip's currency, more than 0"),
        paid_by: z
          .string()
          .nullable()
          .optional()
          .describe(`${PAID_BY_HELP}. Null clears it`),
        plan_id: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Move it onto another plan of the same stop, or null for a cost on the stop itself",
          ),
      },
      annotations: { idempotentHint: true },
    },
    tool(
      async (args: {
        expense_id: string;
        title?: string;
        amount?: number;
        paid_by?: string | null;
        plan_id?: string | null;
      }) => {
        const expense = await expenseAccess(userId, args.expense_id);
        const teamId = expense.trip.teamId;
        if (args.plan_id) {
          const plan = await itemAccess(userId, args.plan_id);
          if (plan.tripId !== expense.tripId)
            throw new Error(`That plan isn't on ${expense.trip.label}.`);
        }
        const paidById =
          args.paid_by === undefined
            ? undefined
            : args.paid_by === null
              ? null
              : await resolvePayer(teamId, userId, args.paid_by);
        await updateExpenseRecord(
          teamId,
          expense.id,
          {
            title: args.title ?? expense.title,
            amount: args.amount ?? expense.amount,
            paidById,
          },
          args.plan_id,
        );
        revalidatePath("/");
        return result(`Updated ${args.title?.trim() ?? expense.title}`);
      },
    ),
  );

  server.registerTool(
    "delete_expense",
    {
      title: "Delete an expense",
      description:
        "Deletes one expense, for everyone on the trip. The plan it was on stays. Only use it when the person asks.",
      inputSchema: { expense_id: z.string() },
      annotations: { destructiveHint: true },
    },
    tool(async ({ expense_id }: { expense_id: string }) => {
      const expense = await expenseAccess(userId, expense_id);
      await deleteExpenseRecord(expense.id);
      revalidatePath("/");
      return result(`Deleted ${expense.title}`);
    }),
  );

  server.registerTool(
    "delete_plan",
    {
      title: "Delete a plan",
      description:
        "Deletes a plan and any files attached to it, for everyone on the trip. Only use it when the person asks.",
      inputSchema: { plan_id: z.string() },
      annotations: { destructiveHint: true },
    },
    tool(async ({ plan_id }: { plan_id: string }) => {
      const item = await itemAccess(userId, plan_id);
      // Stored files go too, the same as deleting from the app.
      const files = await prisma.attachment.findMany({
        where: { itemId: item.id, blobUrl: { not: null } },
        select: { blobUrl: true },
      });
      await prisma.tripItem.delete({ where: { id: item.id } });
      await Promise.allSettled(files.map(removeFile));
      revalidatePath("/");
      return result(`Deleted ${item.title}`);
    }),
  );

  return server;
}

async function handle(req: Request) {
  const origin = originOf(req);
  const challenge = (error?: string) =>
    new Response(JSON.stringify({ error: error ?? "unauthorized" }), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        ...CORS_HEADERS,
        "WWW-Authenticate":
          `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource${MCP_PATH}"` +
          (error ? `, error="${error}"` : ""),
      },
    });

  const header = req.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return challenge();
  const token = header.slice(7).trim();
  const grant = await verifyAccessToken(token);
  if (!grant) return challenge("invalid_token");

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const server = buildServer(grant.userId);
  await server.connect(transport);
  const response = await transport.handleRequest(req, {
    authInfo: {
      token,
      clientId: grant.clientId,
      scopes: grant.scope.split(" "),
      expiresAt: Math.floor(grant.accessExpiresAt.getTime() / 1000),
      extra: { userId: grant.userId },
    },
  });
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(response.body, { status: response.status, headers });
}

export const POST = handle;

// A stateless server has no stream to open and no session to end, and
// answering GET with a stream would hold a serverless function open until it
// times out. 405 is how the spec says "not offered here", and clients carry
// on with POST alone.
function notAllowed() {
  return new Response(null, {
    status: 405,
    headers: { Allow: "POST, OPTIONS", ...CORS_HEADERS },
  });
}
export const GET = notAllowed;
export const DELETE = notAllowed;

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
