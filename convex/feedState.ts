import { demandedSportTypes } from "./alerts";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { v } from "convex/values";

/** Failed passes in a row before the operator is mailed. With the idle skip, consecutive passes are minutes apart while a window is open and up to half an hour apart while idle. */
export const ALARM_AFTER_TICKS = 10;

/** The discovered host order is trusted for this long before the entry page is read again. */
export const HOSTS_TTL_MS = 10 * 60 * 1000;

/**
 * The schedule cache (the subscribed fixtures the last full pass saw) is
 * trusted for this long before a fresh pass must refresh it. The feed lists
 * fixtures at least an hour before kick-off, so a half-hour cadence discovers
 * any subscribed match with margin to spare before its fetch window opens.
 */
export const SCHEDULE_TTL_MS = 30 * 60 * 1000;

/** A subscribed match opens the fetch window this long before its listed kick-off. */
export const WINDOW_OPEN_BEFORE_MS = 30 * 60 * 1000;

/** A subscribed match closes the fetch window this long after its listed kick-off: long after the 45-minute mail window, so a delayed stream start is still caught at one-minute precision. */
export const WINDOW_OPEN_AFTER_MS = 3 * 60 * 60 * 1000;

const current = async (ctx: Pick<QueryCtx, "db">) => (await ctx.db.query("feedState").first()) ?? null;

export const get = internalQuery({
  args: {},
  handler: async (ctx) => current(ctx),
});

/** Persists the working host order (empty clears it, forcing re-discovery next pass). */
export const setHosts = internalMutation({
  args: { hosts: v.array(v.string()) },
  handler: async (ctx, { hosts }) => {
    const state = await current(ctx);
    const now = Date.now();
    if (state === null) await ctx.db.insert("feedState", { hosts, hostsAt: now, failureStreak: 0, alarmRaised: false });
    else await ctx.db.patch(state._id, { hosts, hostsAt: now });
  },
});

/**
 * The tick's cheap pre-flight: whether this minute can skip everything.
 * Skipping needs both a fresh schedule cache and no subscribed fixture inside
 * the fetch window. A demanded sport missing from a pass keeps the cache
 * unfresh, so a persistently failing sport degrades to the old always-fetch
 * behavior instead of to skipping. Open-ended rows (null kick-off, e.g.
 * session feeds) always count as in-window until a pass drops them.
 */
export const plan = internalQuery({
  args: {},
  handler: async (ctx) => {
    const sportTypes = await demandedSportTypes(ctx);
    if (sportTypes.length === 0) return { sportTypes, skip: true };
    const state = await current(ctx);
    const fresh = typeof state?.scheduleAt === "number" && Date.now() - state.scheduleAt <= SCHEDULE_TTL_MS;
    if (!fresh) return { sportTypes, skip: false };
    const now = Date.now();
    for (const row of await ctx.db.query("schedule").collect()) {
      if (
        row.kickoffMs === null ||
        (now >= row.kickoffMs - WINDOW_OPEN_BEFORE_MS && now <= row.kickoffMs + WINDOW_OPEN_AFTER_MS)
      ) {
        return { sportTypes, skip: false };
      }
    }
    return { sportTypes, skip: true };
  },
});

/**
 * Replaces the schedule rows of exactly the sports this pass fetched (empty
 * included: an empty answer means the sport currently has no subscribed
 * fixture). `refreshAt` marks the whole cache fresh, and is null unless every
 * demanded sport answered, because a missing sport's rows would be stale.
 */
export const setSchedule = internalMutation({
  args: {
    sports: v.array(
      v.object({
        sportId: v.number(),
        rows: v.array(v.object({ matchId: v.number(), kickoffMs: v.union(v.null(), v.number()) })),
      }),
    ),
    refreshAt: v.union(v.null(), v.number()),
  },
  handler: async (ctx, { sports, refreshAt }) => {
    for (const { sportId, rows } of sports) {
      for (const row of await ctx.db.query("schedule").withIndex("by_sport", (q) => q.eq("sportId", sportId)).collect()) {
        await ctx.db.delete(row._id);
      }
      for (const row of rows) await ctx.db.insert("schedule", { sportId, ...row });
    }
    if (refreshAt === null) return;
    const state = await current(ctx);
    if (state === null) return;
    await ctx.db.patch(state._id, { scheduleAt: refreshAt });
  },
});

/**
 * Records one pass's verdict and says whether the operator mail is due.
 * The state change is the claim, so two overlapping passes cannot both mail:
 * "down" fires once when the streak reaches the threshold, "up" once when
 * the feed answers again afterwards.
 */
export const record = internalMutation({
  args: { allFailed: v.boolean() },
  handler: async (ctx, { allFailed }) => {
    const state = await current(ctx);
    const streak = allFailed ? (state?.failureStreak ?? 0) + 1 : 0;
    let mail: "down" | "up" | null = null;
    let alarmRaised = state?.alarmRaised ?? false;
    if (allFailed && !alarmRaised && streak >= ALARM_AFTER_TICKS) {
      alarmRaised = true;
      mail = "down";
    } else if (!allFailed && alarmRaised) {
      alarmRaised = false;
      mail = "up";
    }
    if (state === null) await ctx.db.insert("feedState", { hosts: [], hostsAt: 0, failureStreak: streak, alarmRaised });
    else await ctx.db.patch(state._id, { failureStreak: streak, alarmRaised });
    return { mail, streak };
  },
});
