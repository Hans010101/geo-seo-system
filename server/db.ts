import { eq, ne, isNull, isNotNull, desc, asc, and, or, gte, lte, sql, inArray, like, count, avg } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  InsertUser,
  User,
  users,
  questions,
  collections,
  citations,
  analyses,
  ourContentUrls,
  targetFacts,
  alerts,
  platformConfigs,
  weeklyReports,
  urlMatchRules,
  globalApiKeys,
  schedulerConfigs,
  notificationConfigs,
  notificationLogs,
  sysConfigs,
  monitorKeywords,
  monitorArticles,
  monitorSourceRules,
  monitorReports,
  type InsertQuestion,
  type InsertCollection,
  type InsertCitation,
  type InsertAnalysis,
  type InsertOurContentUrl,
  type InsertTargetFact,
  type InsertAlert,
  type InsertPlatformConfig,
  type InsertWeeklyReport,
  type InsertUrlMatchRule,
  type InsertGlobalApiKey,
  type InsertSchedulerConfig,
  type InsertNotificationConfig,
  type InsertNotificationLog,
  type InsertMonitorKeyword,
  type InsertMonitorArticle,
  type InsertMonitorReport,
} from "../drizzle/schema";
import { MONITOR_RETENTION_DAYS } from "./monitor/util";
import { hammingHex, parseEscalations, severityRank, simHashBands, SIMHASH_MAX_DISTANCE } from "./monitor/signals";


type Database = ReturnType<typeof drizzle>;
export type HyperdriveBinding = Parameters<typeof drizzle>[0];

const requestDatabase = new AsyncLocalStorage<Database>();
let _db: Database | null = null;

/**
 * Keep the existing request-scoped database entry point while D1 owns the
 * connection lifecycle natively.
 */
export async function withHyperdriveDatabase<T>(
  binding: HyperdriveBinding,
  fn: () => Promise<T>,
): Promise<T> {
  return requestDatabase.run(drizzle(binding), fn);
}

export async function getDb() {
  const scopedDb = requestDatabase.getStore();
  if (scopedDb) return scopedDb;

  return _db;
}

// In-memory fallback user store when database is not connected (Cloudflare Workers)
const memoryUsersMap = new Map<string, User>();
let memoryUserIdCounter = 1;

// ==================== User Helpers ====================
export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) {
    const existing = memoryUsersMap.get(user.openId);
    const now = new Date();
    if (existing) {
      const updated: User = {
        ...existing,
        name: user.name !== undefined ? (user.name ?? null) : existing.name,
        email: user.email !== undefined ? (user.email ?? null) : existing.email,
        passwordHash: user.passwordHash !== undefined ? (user.passwordHash ?? null) : existing.passwordHash,
        loginMethod: user.loginMethod !== undefined ? (user.loginMethod ?? null) : existing.loginMethod,
        role: user.role !== undefined ? user.role : existing.role,
        lastSignedIn: user.lastSignedIn !== undefined ? user.lastSignedIn : now,
        updatedAt: now,
      };
      memoryUsersMap.set(user.openId, updated);
    } else {
      const newUser: User = {
        id: memoryUserIdCounter++,
        openId: user.openId,
        name: user.name ?? null,
        email: user.email ?? null,
        passwordHash: user.passwordHash ?? null,
        loginMethod: user.loginMethod ?? null,
        role: user.role ?? "user",
        isBanned: false,
        createdAt: now,
        updatedAt: now,
        lastSignedIn: user.lastSignedIn ?? now,
      };
      memoryUsersMap.set(user.openId, newUser);
    }
    return;
  }
  try {
    const values: InsertUser = { openId: user.openId };
    const updateSet: Record<string, unknown> = {};
    const textFields = ["name", "email", "loginMethod", "passwordHash"] as const;
    type TextField = (typeof textFields)[number];
    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };
    textFields.forEach(assignNullable);
    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    }
    if (!values.lastSignedIn) values.lastSignedIn = new Date();
    if (Object.keys(updateSet).length === 0) updateSet.lastSignedIn = new Date();
    await db.insert(users).values(values).onConflictDoUpdate({ target: users.openId, set: updateSet });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return memoryUsersMap.get(openId);
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function getUserByEmail(email: string) {
  const db = await getDb();
  if (!db) {
    for (const u of memoryUsersMap.values()) {
      if (u.email === email) return u;
    }
    return undefined;
  }
  const result = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return result.length > 0 ? result[0] : undefined;
}

export async function listUsers() {
  const db = await getDb();
  if (!db) return Array.from(memoryUsersMap.values());
  return db.select().from(users).orderBy(asc(users.id));
}

export async function updateUserRole(id: number, role: "user" | "admin" | "developer") {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({ role }).where(eq(users.id, id));
}

export async function deleteUser(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(users).where(eq(users.id, id));
}

export async function getUserById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return result[0];
}

export async function setUserBanned(id: number, isBanned: boolean) {
  const db = await getDb();
  if (!db) return;
  await db.update(users).set({ isBanned }).where(eq(users.id, id));
}

// ==================== Questions Helpers ====================
export async function listQuestions(filters?: {
  brandLine?: string;
  dimension?: string;
  language?: string;
  status?: string;
  includeArchived?: boolean;
}) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [];
  if (filters?.brandLine) conditions.push(eq(questions.brandLine, filters.brandLine as any));
  if (filters?.dimension) conditions.push(eq(questions.dimension, filters.dimension as any));
  if (filters?.language) conditions.push(eq(questions.language, filters.language as any));
  if (filters?.status) {
    conditions.push(eq(questions.status, filters.status as any));
  } else if (!filters?.includeArchived) {
    // By default, exclude archived questions
    conditions.push(sql`${questions.status} != 'archived'`);
  }
  if (conditions.length > 0) {
    return db.select().from(questions).where(and(...conditions)).orderBy(asc(questions.questionId));
  }
  return db.select().from(questions).orderBy(asc(questions.questionId));
}

export async function getQuestionById(questionId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(questions).where(eq(questions.questionId, questionId)).limit(1);
  return result[0];
}

export async function createQuestion(data: InsertQuestion) {
  const db = await getDb();
  if (!db) return;
  await db.insert(questions).values(data);
}

export async function updateQuestion(questionId: string, data: Partial<InsertQuestion>) {
  const db = await getDb();
  if (!db) return;
  await db.update(questions).set(data).where(eq(questions.questionId, questionId));
}

export async function deleteQuestion(questionId: string) {
  const db = await getDb();
  if (!db) return;
  await db.delete(questions).where(eq(questions.questionId, questionId));
}

// ==================== Collections Helpers ====================
export async function listCollections(filters?: {
  questionId?: string;
  platform?: string;
  batchId?: string;
  status?: string;
  startTime?: number;
  endTime?: number;
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { data: [], total: 0 };
  const conditions = [];
  if (filters?.questionId) conditions.push(eq(collections.questionId, filters.questionId));
  if (filters?.platform) conditions.push(eq(collections.platform, filters.platform as any));
  if (filters?.batchId) conditions.push(eq(collections.batchId, filters.batchId));
  if (filters?.status) conditions.push(eq(collections.status, filters.status as any));
  if (filters?.startTime) conditions.push(gte(collections.timestamp, filters.startTime));
  if (filters?.endTime) conditions.push(lte(collections.timestamp, filters.endTime));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [data, totalResult] = await Promise.all([
    db
      .select()
      .from(collections)
      .where(whereClause)
      .orderBy(desc(collections.timestamp))
      .limit(filters?.limit || 50)
      .offset(filters?.offset || 0),
    db.select({ count: count() }).from(collections).where(whereClause),
  ]);

  return { data, total: totalResult[0]?.count || 0 };
}

export async function getCollectionById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(collections).where(eq(collections.id, id)).limit(1);
  return result[0];
}

export async function createCollection(data: InsertCollection) {
  const db = await getDb();
  if (!db) return null;
  const [result] = await db.insert(collections).values(data).returning({ id: collections.id });
  return result.id;
}

export async function updateCollection(id: number, data: Partial<InsertCollection>) {
  const db = await getDb();
  if (!db) return;
  await db.update(collections).set(data).where(eq(collections.id, id));
}

// ==================== Citations Helpers ====================
export async function getCitationsByCollectionId(collectionId: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(citations).where(eq(citations.collectionId, collectionId)).orderBy(asc(citations.position));
}

export async function createCitations(data: InsertCitation[]) {
  const db = await getDb();
  if (!db) return;
  if (data.length === 0) return;
  await db.insert(citations).values(data);
}

export async function getTopCitedUrls(limit: number = 20, startTime?: number, endTime?: number) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [];
  if (startTime) conditions.push(gte(collections.timestamp, startTime));
  if (endTime) conditions.push(lte(collections.timestamp, endTime));
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  return db
    .select({
      domain: citations.domain,
      url: citations.url,
      title: citations.title,
      sourceType: citations.sourceType,
      citationCount: count(),
    })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(whereClause)
    .groupBy(citations.url, citations.domain, citations.title, citations.sourceType)
    .orderBy(desc(count()))
    .limit(limit);
}

export async function getCitationDomainDistribution(startTime?: number, endTime?: number) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [];
  if (startTime) conditions.push(gte(collections.timestamp, startTime));
  if (endTime) conditions.push(lte(collections.timestamp, endTime));
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  return db
    .select({
      domain: citations.domain,
      count: count(),
      sourceType: citations.sourceType,
    })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(whereClause)
    .groupBy(citations.domain, citations.sourceType)
    .orderBy(desc(count()));
}

// ==================== Analyses Helpers ====================
export async function getAnalysisByCollectionId(collectionId: number) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(analyses).where(eq(analyses.collectionId, collectionId)).limit(1);
  return result[0];
}

export async function createAnalysis(data: InsertAnalysis) {
  const db = await getDb();
  if (!db) return;
  await db.insert(analyses).values(data);
}

export async function deleteAnalysisByCollectionId(collectionId: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(analyses).where(eq(analyses.collectionId, collectionId));
}

export async function getSentimentTrend(questionId: string, platform?: string) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [eq(collections.questionId, questionId)];
  if (platform) conditions.push(eq(collections.platform, platform as any));
  conditions.push(eq(collections.status, "success"));

  return db
    .select({
      timestamp: collections.timestamp,
      platform: collections.platform,
      sentimentScore: analyses.sentimentScore,
      overallTone: analyses.overallTone,
    })
    .from(collections)
    .leftJoin(analyses, eq(analyses.collectionId, collections.id))
    .where(and(...conditions))
    .orderBy(asc(collections.timestamp));
}

// ==================== Dashboard Helpers ====================
export async function getDashboardSummary(startTime?: number, endTime?: number) {
  const db = await getDb();
  if (!db) {
    return {
      overallSentimentAvg: 0,
      friendlySourceRate: 0,
      targetFactsCoverage: 0,
      ourContentRate: 0,
      alertCount: 0,
      platformBreakdown: [],
      totalCollections: 0,
    };
  }

  const conditions = [eq(collections.status, "success")];
  if (startTime) conditions.push(gte(collections.timestamp, startTime));
  if (endTime) conditions.push(lte(collections.timestamp, endTime));
  const whereClause = and(...conditions);

  // 1. Total collections count + platform breakdown via SQL aggregation
  const totalResult = await db
    .select({ count: count() })
    .from(collections)
    .where(whereClause);
  const totalCollections = totalResult[0]?.count || 0;

  if (totalCollections === 0) {
    return {
      overallSentimentAvg: 0,
      friendlySourceRate: 0,
      targetFactsCoverage: 0,
      ourContentRate: 0,
      alertCount: 0,
      platformBreakdown: [],
      totalCollections: 0,
    };
  }

  // 2. Overall sentiment average via SQL AVG with JOIN
  const sentimentResult = await db
    .select({ avgScore: avg(analyses.sentimentScore) })
    .from(analyses)
    .innerJoin(collections, eq(analyses.collectionId, collections.id))
    .where(whereClause);
  const overallSentimentAvg = Number(sentimentResult[0]?.avgScore) || 0;

  // 3. Citation stats via SQL COUNT + conditional aggregation
  const citationStatsResult = await db
    .select({
      total: count(),
      friendlyCount: sql<number>`SUM(CASE WHEN ${citations.sourceType} IN ('our_content', 'friendly') THEN 1 ELSE 0 END)`,
      ourContentCount: sql<number>`SUM(CASE WHEN ${citations.isOurContent} = true THEN 1 ELSE 0 END)`,
    })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(whereClause);
  const totalCitations = citationStatsResult[0]?.total || 0;
  const friendlyCount = Number(citationStatsResult[0]?.friendlyCount) || 0;
  const ourContentCount = Number(citationStatsResult[0]?.ourContentCount) || 0;
  const friendlySourceRate = totalCitations > 0 ? friendlyCount / totalCitations : 0;
  const ourContentRate = totalCitations > 0 ? ourContentCount / totalCitations : 0;

  // 4. Alerts count
  // GEO metrics count GEO alerts only; 舆情 negative_article alerts have their own reports.
  const alertConditions = [ne(alerts.alertType, "negative_article")];
  if (startTime) alertConditions.push(gte(alerts.createdAt, new Date(startTime)));
  if (endTime) alertConditions.push(lte(alerts.createdAt, new Date(endTime)));
  const alertResult = await db
    .select({ count: count() })
    .from(alerts)
    .where(and(...alertConditions));

  // 5. Target facts coverage — still needs in-memory (JSON column)
  let targetFactsCoverage = 0;
  const factsRows = await db
    .select({ targetFactsCheck: analyses.targetFactsCheck })
    .from(analyses)
    .innerJoin(collections, eq(analyses.collectionId, collections.id))
    .where(and(whereClause, sql`${analyses.targetFactsCheck} IS NOT NULL`));
  if (factsRows.length > 0) {
    let trueCount = 0;
    let totalFactCount = 0;
    factsRows.forEach((row) => {
      const fc = row.targetFactsCheck as Record<string, boolean>;
      if (fc) {
        Object.values(fc).forEach((v) => {
          totalFactCount++;
          if (v) trueCount++;
        });
      }
    });
    targetFactsCoverage = totalFactCount > 0 ? trueCount / totalFactCount : 0;
  }

  // 6. Platform breakdown via SQL GROUP BY
  const platformStats = await db
    .select({
      platform: collections.platform,
      collectionCount: count(),
      sentimentAvg: avg(analyses.sentimentScore),
    })
    .from(collections)
    .leftJoin(analyses, eq(analyses.collectionId, collections.id))
    .where(whereClause)
    .groupBy(collections.platform);

  const platformCitationStats = await db
    .select({
      platform: collections.platform,
      citationCount: count(),
    })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(whereClause)
    .groupBy(collections.platform);
  const citationByPlatform = new Map(platformCitationStats.map(p => [p.platform, p.citationCount]));

  // Top domains per platform
  const topDomainsResult = await db
    .select({
      platform: collections.platform,
      domain: citations.domain,
      domainCount: count(),
    })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(whereClause)
    .groupBy(collections.platform, citations.domain)
    .orderBy(desc(count()));

  const topDomainsByPlatform = new Map<string, { domain: string; count: number }[]>();
  topDomainsResult.forEach((row) => {
    if (!row.domain) return;
    const list = topDomainsByPlatform.get(row.platform) || [];
    if (list.length < 3) {
      list.push({ domain: row.domain, count: row.domainCount });
      topDomainsByPlatform.set(row.platform, list);
    }
  });

  const platformBreakdown = platformStats.map((p) => ({
    platform: p.platform,
    sentimentAvg: Number(p.sentimentAvg) || 0,
    collectionCount: p.collectionCount,
    citationCountAvg: p.collectionCount > 0
      ? (citationByPlatform.get(p.platform) || 0) / p.collectionCount
      : 0,
    topDomains: topDomainsByPlatform.get(p.platform) || [],
  }));

  return {
    overallSentimentAvg: Math.round(overallSentimentAvg * 10) / 10,
    friendlySourceRate: Math.round(friendlySourceRate * 1000) / 10,
    targetFactsCoverage: Math.round(targetFactsCoverage * 1000) / 10,
    ourContentRate: Math.round(ourContentRate * 1000) / 10,
    alertCount: alertResult[0]?.count || 0,
    platformBreakdown,
    totalCollections,
  };
}

// ==================== Our Content URLs Helpers ====================
export async function listOurContentUrls(filters?: { isActive?: boolean; contentType?: string }) {
  const db = await getDb();
  if (!db) return [];
  const conditions = [];
  if (filters?.isActive !== undefined) conditions.push(eq(ourContentUrls.isActive, filters.isActive));
  if (filters?.contentType) conditions.push(eq(ourContentUrls.contentType, filters.contentType as any));
  if (conditions.length > 0) {
    return db.select().from(ourContentUrls).where(and(...conditions)).orderBy(desc(ourContentUrls.createdAt));
  }
  return db.select().from(ourContentUrls).orderBy(desc(ourContentUrls.createdAt));
}

export async function createOurContentUrl(data: InsertOurContentUrl) {
  const db = await getDb();
  if (!db) return;
  await db.insert(ourContentUrls).values(data);
}

export async function updateOurContentUrl(id: number, data: Partial<InsertOurContentUrl>) {
  const db = await getDb();
  if (!db) return;
  await db.update(ourContentUrls).set(data).where(eq(ourContentUrls.id, id));
}

export async function deleteOurContentUrl(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(ourContentUrls).where(eq(ourContentUrls.id, id));
}

export async function batchCreateOurContentUrls(data: InsertOurContentUrl[]) {
  const db = await getDb();
  if (!db) return;
  if (data.length === 0) return;
  await db.insert(ourContentUrls).values(data);
}

// ==================== Target Facts Helpers ====================
export async function listTargetFacts(activeOnly?: boolean) {
  const db = await getDb();
  if (!db) return [];
  if (activeOnly) {
    return db.select().from(targetFacts).where(eq(targetFacts.isActive, true)).orderBy(asc(targetFacts.factKey));
  }
  return db.select().from(targetFacts).orderBy(asc(targetFacts.factKey));
}

export async function createTargetFact(data: InsertTargetFact) {
  const db = await getDb();
  if (!db) return;
  await db.insert(targetFacts).values(data);
}

export async function updateTargetFact(id: number, data: Partial<InsertTargetFact>) {
  const db = await getDb();
  if (!db) return;
  await db.update(targetFacts).set(data).where(eq(targetFacts.id, id));
}

export async function deleteTargetFact(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(targetFacts).where(eq(targetFacts.id, id));
}

// ==================== Alerts Helpers ====================
export async function listAlerts(filters?: { severity?: string; isRead?: boolean; status?: "active" | "resolved" | "dismissed"; domain?: "sentiment" | "geo"; limit?: number; offset?: number }) {
  const db = await getDb();
  if (!db) return { data: [], total: 0 };
  const conditions = [];
  const targetStatus = filters?.status ?? "active";
  if (filters?.severity) conditions.push(eq(alerts.severity, filters.severity as any));
  if (filters?.isRead !== undefined) conditions.push(eq(alerts.isRead, filters.isRead));
  if (filters?.domain === "sentiment") conditions.push(eq(alerts.alertType, "negative_article"));
  if (filters?.domain === "geo") conditions.push(ne(alerts.alertType, "negative_article"));
  conditions.push(eq(alerts.status, targetStatus as any));
  // Alerts merged into an event are listed under it (listAlertEventMembers).
  conditions.push(isNull(alerts.eventId));
  // A dedup key represents one event. Older occurrences remain auditable, but only
  // the latest row is shown and counted in the action queue.
  conditions.push(sql`(${alerts.dedupKey} IS NULL OR ${alerts.id} = (
    SELECT MAX(a2.id) FROM alerts a2
    WHERE a2.dedupKey = ${alerts.dedupKey} AND a2.status = ${targetStatus}
  ))`);
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [data, totalResult] = await Promise.all([
    db.select({
      id: alerts.id,
      alertType: alerts.alertType,
      severity: alerts.severity,
      title: alerts.title,
      description: alerts.description,
      relatedCollectionId: alerts.relatedCollectionId,
      relatedArticleId: sql<number | null>`CASE
        WHEN ${alerts.alertType} = 'negative_article' THEN (
          SELECT ${monitorArticles.id} FROM ${monitorArticles}
          WHERE ${monitorArticles.urlHash} = substr(${alerts.dedupKey}, 18)
          LIMIT 1
        ) ELSE NULL END`,
      relatedQuestionId: alerts.relatedQuestionId,
      relatedPlatform: alerts.relatedPlatform,
      isRead: alerts.isRead,
      status: alerts.status,
      dedupKey: alerts.dedupKey,
      resolvedAt: alerts.resolvedAt,
      resolvedBy: alerts.resolvedBy,
      resolutionNote: alerts.resolutionNote,
      escalations: alerts.escalations,
      occurrenceCount: sql<number>`CASE WHEN ${alerts.dedupKey} IS NULL THEN 1 ELSE (
        SELECT COUNT(*) FROM alerts a3
        WHERE a3.dedupKey = ${alerts.dedupKey} AND a3.status = ${targetStatus}
      ) END`,
      mergedCount: sql<number>`(SELECT COUNT(*) FROM alerts m WHERE m.eventId = ${alerts.id})`,
      createdAt: alerts.createdAt,
      questionText: questions.text,
    })
    .from(alerts)
    .leftJoin(questions, eq(alerts.relatedQuestionId, questions.questionId))
    .where(whereClause)
    .orderBy(desc(alerts.createdAt))
    .limit(filters?.limit || 100)
    .offset(filters?.offset || 0),
    db.select({ count: count() }).from(alerts).where(whereClause),
  ]);

  return { data, total: totalResult[0]?.count || 0 };
}

export async function createAlert(data: InsertAlert): Promise<number | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const [result] = await db.insert(alerts).values(data).returning({ id: alerts.id });
  return result?.id;
}

/** Open negative_article events of the last hours with what event matching needs, newest first. */
export async function listOpenAlertEvents(withinHours: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({ id: alerts.id, severity: alerts.severity, title: monitorArticles.title, summary: monitorArticles.analysisSummary })
    .from(alerts)
    .innerJoin(monitorArticles, eq(monitorArticles.urlHash, sql`substr(${alerts.dedupKey}, 18)`))
    .where(and(
      eq(alerts.alertType, "negative_article"),
      eq(alerts.status, "active"),
      isNull(alerts.eventId),
      gte(alerts.createdAt, new Date(Date.now() - withinHours * 3_600_000)),
    ))
    .orderBy(desc(alerts.id))
    .limit(300);
}

export async function listAlertEventMembers(eventId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({ id: alerts.id, severity: alerts.severity, title: alerts.title, description: alerts.description, createdAt: alerts.createdAt })
    .from(alerts)
    .where(eq(alerts.eventId, eventId))
    .orderBy(desc(alerts.id))
    .limit(100);
}

/** The event takes the highest severity of its alerts. */
export async function raiseAlertEvent(eventId: number, severity: string, reason: string) {
  const db = await getDb();
  if (!db) return;
  const [event] = await db
    .select({ severity: alerts.severity, title: alerts.title, escalations: alerts.escalations })
    .from(alerts).where(eq(alerts.id, eventId)).limit(1);
  if (!event || severityRank(severity) <= severityRank(event.severity)) return;
  await updateAlertEscalation(eventId, {
    severity,
    title: event.title,
    escalations: [...parseEscalations(event.escalations), { at: Date.now(), from: event.severity, to: severity, reason }].slice(-20),
  });
}

export async function markAlertRead(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.update(alerts).set({ isRead: true }).where(eq(alerts.id, id));
}

export async function markAllAlertsRead() {
  const db = await getDb();
  if (!db) return;
  await db.update(alerts).set({ isRead: true }).where(eq(alerts.isRead, false));
}

// H2 (2026-06): explicit workflow status mutations.
export async function setAlertStatus(
  id: number,
  status: "active" | "resolved" | "dismissed",
  resolution?: { by?: string | null; note?: string | null },
) {
  const db = await getDb();
  if (!db) return;
  const [current] = await db
    .select({ dedupKey: alerts.dedupKey })
    .from(alerts)
    .where(eq(alerts.id, id))
    .limit(1);
  if (!current) return;
  const patch: Record<string, unknown> = { status };
  if (status !== "active") {
    patch.isRead = true;
    patch.resolvedAt = Date.now();
    patch.resolvedBy = resolution?.by || null;
    patch.resolutionNote = resolution?.note || null;
  }
  const eventWhere = current.dedupKey
    ? and(eq(alerts.dedupKey, current.dedupKey), eq(alerts.status, "active"))
    : eq(alerts.id, id);
  await db.update(alerts).set(patch).where(eventWhere);
  // Closing an event closes the alerts merged into it.
  await db.update(alerts).set(patch).where(and(eq(alerts.eventId, id), eq(alerts.status, "active")));
}

// H3 (2026-06): "has the same (qid×platform×type) been alerted recently?" check.
// Used by checkAlerts to dedupe within the configured window before inserting a new row.
export async function findRecentAlertByDedupKey(dedupKey: string, withinHours = 7 * 24): Promise<{ id: number; createdAt: Date | null } | null> {
  const db = await getDb();
  if (!db) return null;
  const cutoff = new Date(Date.now() - withinHours * 3600 * 1000);
  const rows = await db
    .select({ id: alerts.id, createdAt: alerts.createdAt })
    .from(alerts)
    .where(and(
      eq(alerts.dedupKey, dedupKey),
      or(eq(alerts.status, "active"), gte(alerts.createdAt, cutoff)),
    ))
    .orderBy(desc(alerts.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

/** The open negative_article alert for an event, with its severity timeline. */
export async function getActiveAlertByDedupKey(dedupKey: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select({ id: alerts.id, severity: alerts.severity, title: alerts.title, escalations: alerts.escalations, eventId: alerts.eventId })
    .from(alerts)
    .where(and(eq(alerts.dedupKey, dedupKey), eq(alerts.status, "active")))
    .orderBy(desc(alerts.id))
    .limit(1);
  return rows[0];
}

export async function updateAlertEscalation(id: number, patch: { severity: string; title: string; escalations: unknown[] }) {
  const db = await getDb();
  if (!db) return;
  await db
    .update(alerts)
    .set({ severity: patch.severity as any, title: patch.title.slice(0, 256), escalations: patch.escalations, isRead: false })
    .where(eq(alerts.id, id));
}

// H3 (2026-06): fetch the most recent prior sentimentScore for the same (questionId, platform)
// excluding the current collection. Used for relative-trigger decision in checkAlerts.
// Returns null when no prior analyzed collection exists (i.e. first-time-of-pair).
export async function getPriorSentimentScore(questionId: string, platform: string, excludeCollectionId: number): Promise<number | null> {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({ score: analyses.sentimentScore, collectionId: collections.id })
    .from(analyses)
    .innerJoin(collections, eq(analyses.collectionId, collections.id))
    .where(and(
      eq(collections.questionId, questionId),
      eq(collections.platform, platform),
      eq(collections.status, "success" as any),
      sql`${collections.id} <> ${excludeCollectionId}`,
      sql`${analyses.sentimentScore} IS NOT NULL`,
    ))
    .orderBy(desc(collections.id))
    .limit(1);
  return rows[0]?.score ?? null;
}

// ==================== Platform Configs Helpers ====================
export async function listPlatformConfigs() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(platformConfigs)
    .where(sql`${platformConfigs.platform} NOT IN ('copilot')`)
    .orderBy(asc(platformConfigs.platform));
}

export async function getPlatformConfig(platform: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(platformConfigs)
    .where(eq(platformConfigs.platform, platform as any))
    .limit(1);
  return result[0];
}

export async function upsertPlatformConfig(data: InsertPlatformConfig) {
  const db = await getDb();
  if (!db) return;
  await db
    .insert(platformConfigs)
    .values(data)
    .onConflictDoUpdate({
      target: platformConfigs.platform,
      set: {
        displayName: data.displayName,
        isEnabled: data.isEnabled,
        apiKeyEncrypted: data.apiKeyEncrypted,
        apiBaseUrl: data.apiBaseUrl,
        modelVersion: data.modelVersion,
        collectFrequency: data.collectFrequency,
        extraConfig: data.extraConfig,
      },
    });
}

export async function deletePlatformConfig(platform: string) {
  const db = await getDb();
  if (!db) return;
  await db.delete(platformConfigs).where(eq(platformConfigs.platform, platform as any));
}

// ==================== Global API Keys Helpers ====================
export async function listGlobalApiKeys() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(globalApiKeys).orderBy(globalApiKeys.sortOrder);
}

export async function upsertGlobalApiKey(data: InsertGlobalApiKey & { id?: number }) {
  const db = await getDb();
  if (!db) return;
  if (data.id) {
    // Update existing
    await db
      .update(globalApiKeys)
      .set({
        name: data.name,
        apiKey: data.apiKey,
        baseUrl: data.baseUrl,
        coveredPlatforms: data.coveredPlatforms,
        isActive: data.isActive,
        sortOrder: data.sortOrder,
      })
      .where(eq(globalApiKeys.id, data.id));
  } else {
    // Insert new
    await db.insert(globalApiKeys).values({
      name: data.name,
      apiKey: data.apiKey,
      baseUrl: data.baseUrl,
      coveredPlatforms: data.coveredPlatforms,
      isActive: data.isActive ?? true,
      sortOrder: data.sortOrder ?? 0,
    });
  }
}

export async function deleteGlobalApiKey(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(globalApiKeys).where(eq(globalApiKeys.id, id));
}

// ==================== Weekly Reports Helpers ====================
export async function getWeeklyReport(reportWeek: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db
    .select()
    .from(weeklyReports)
    .where(eq(weeklyReports.reportWeek, reportWeek))
    .limit(1);
  return result[0];
}

export async function listWeeklyReports(limit: number = 12) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(weeklyReports).orderBy(desc(weeklyReports.generatedAt), desc(weeklyReports.id)).limit(limit);
}

export async function getReportAlerts(startTime: number, endTime: number) {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(alerts)
    .where(and(
      ne(alerts.alertType, "negative_article"),
      gte(alerts.createdAt, new Date(startTime)),
      lte(alerts.createdAt, new Date(endTime)),
    ))
    .orderBy(desc(alerts.createdAt)).limit(10);
}

export async function upsertWeeklyReport(data: InsertWeeklyReport) {
  const db = await getDb();
  if (!db) return;
  await db
    .insert(weeklyReports)
    .values(data)
    .onConflictDoUpdate({
      target: weeklyReports.reportWeek,
      set: {
        reportPeriod: data.reportPeriod,
        summaryMetrics: data.summaryMetrics,
        platformBreakdown: data.platformBreakdown,
        questionDetails: data.questionDetails,
        citationAnalysis: data.citationAnalysis,
        alertsSummary: data.alertsSummary,
        generatedAt: data.generatedAt,
      },
    });
}

// ==================== URL Match Rules Helpers ====================
export async function listUrlMatchRules() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(urlMatchRules).where(eq(urlMatchRules.isActive, true));
}

export async function createUrlMatchRule(data: InsertUrlMatchRule) {
  const db = await getDb();
  if (!db) return;
  await db.insert(urlMatchRules).values(data);
}

export async function deleteUrlMatchRule(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(urlMatchRules).where(eq(urlMatchRules.id, id));
}

// ==================== Batch Progress Helper ====================
export async function getBatchProgress(batchId: string) {
  const db = await getDb();
  if (!db) return { total: 0, completed: 0, failed: 0, pending: 0 };
  const batchCollections = await db
    .select({ status: collections.status })
    .from(collections)
    .where(eq(collections.batchId, batchId));
  const total = batchCollections.length;
  const completed = batchCollections.filter((c) => c.status === "success").length;
  const failed = batchCollections.filter((c) => c.status === "failed" || c.status === "refused").length;
  const pending = batchCollections.filter((c) => c.status === "pending").length;
  return { total, completed, failed, pending };
}

// ==================== Heatmap Data Helper ====================
export async function getHeatmapData(startTime?: number, endTime?: number) {
  const db = await getDb();
  if (!db) return [];

  const conditions = [eq(collections.status, "success")];
  if (startTime) conditions.push(gte(collections.timestamp, startTime));
  if (endTime) conditions.push(lte(collections.timestamp, endTime));

  const rows = await db
    .select({
      questionId: collections.questionId,
      platform: collections.platform,
      avgScore: avg(analyses.sentimentScore),
    })
    .from(collections)
    .innerJoin(analyses, eq(analyses.collectionId, collections.id))
    .where(and(...conditions))
    .groupBy(collections.questionId, collections.platform);

  return rows.map((row) => ({
    questionId: row.questionId,
    platform: row.platform,
    avgScore: Math.round((Number(row.avgScore) || 0) * 10) / 10,
  }));
}

// ==================== Uncited Our Content Helper ====================
export async function getUncitedOurContent(startTime?: number, endTime?: number) {
  const db = await getDb();
  if (!db) return [];

  const allOurUrls = await db
    .select()
    .from(ourContentUrls)
    .where(eq(ourContentUrls.isActive, true));

  if (allOurUrls.length === 0) return [];

  const conditions = [];
  if (startTime) conditions.push(gte(collections.timestamp, startTime));
  if (endTime) conditions.push(lte(collections.timestamp, endTime));
  conditions.push(eq(citations.isOurContent, true));

  const citedUrls = await db
    .select({ url: citations.url })
    .from(citations)
    .innerJoin(collections, eq(citations.collectionId, collections.id))
    .where(and(...conditions));

  const citedUrlSet = new Set(citedUrls.map((c) => c.url));

  return allOurUrls.filter((u) => !citedUrlSet.has(u.url as string));
}

// ==================== Batch Collection Operations ====================

export async function batchDeleteCollections(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const db = await getDb();
  if (!db) return 0;
  // Delete related citations and analyses first
  await db.delete(citations).where(inArray(citations.collectionId, ids));
  await db.delete(analyses).where(inArray(analyses.collectionId, ids));
  const result = await db.delete(collections).where(inArray(collections.id, ids));
  return (result as any)?.[0]?.affectedRows ?? ids.length;
}

export async function getCollectionsByIds(ids: number[]) {
  if (ids.length === 0) return [];
  const db = await getDb();
  if (!db) return [];
  return db.select().from(collections).where(inArray(collections.id, ids));
}

// ==================== Scheduler Config Helpers ====================
export async function getSchedulerConfig() {
  const db = await getDb();
  if (!db) return null;
  const result = await db.select().from(schedulerConfigs).limit(1);
  return result[0] ?? null;
}

export async function upsertSchedulerConfig(data: Partial<InsertSchedulerConfig>) {
  const db = await getDb();
  if (!db) return;
  const existing = await getSchedulerConfig();
  if (existing) {
    const updateSet: Record<string, unknown> = {};
    if (data.enabled !== undefined) updateSet.enabled = data.enabled;
    if (data.cronExpression !== undefined) updateSet.cronExpression = data.cronExpression;
    if (data.concurrency !== undefined) updateSet.concurrency = data.concurrency;
    if (data.lastRunAt !== undefined) updateSet.lastRunAt = data.lastRunAt;
    if (data.monitorEnabled !== undefined) updateSet.monitorEnabled = data.monitorEnabled;
    if (data.monitorCron !== undefined) updateSet.monitorCron = data.monitorCron;
    if (data.monitorLastRunAt !== undefined) updateSet.monitorLastRunAt = data.monitorLastRunAt;
    if (Object.keys(updateSet).length > 0) {
      await db.update(schedulerConfigs).set(updateSet).where(eq(schedulerConfigs.id, existing.id));
    }
  } else {
    await db.insert(schedulerConfigs).values({
      enabled: data.enabled ?? false,
      cronExpression: data.cronExpression ?? "0 8 * * *",
      concurrency: data.concurrency ?? 5,
      lastRunAt: data.lastRunAt ?? null,
    });
  }
}

// ==================== System Config (singleton k/v) Helpers ====================
export async function getSysConfig(key: string): Promise<string | null> {
  const db = await getDb();
  if (!db) return null;
  const result = await db
    .select()
    .from(sysConfigs)
    .where(eq(sysConfigs.configKey, key))
    .limit(1);
  return result[0]?.configValue ?? null;
}

export async function setSysConfig(key: string, value: string): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const existing = await db
    .select()
    .from(sysConfigs)
    .where(eq(sysConfigs.configKey, key))
    .limit(1);
  if (existing[0]) {
    await db
      .update(sysConfigs)
      .set({ configValue: value })
      .where(eq(sysConfigs.id, existing[0].id));
  } else {
    await db.insert(sysConfigs).values({ configKey: key, configValue: value });
  }
}

export async function incrementSysConfig(key: string, amount = 1): Promise<void> {
  const db = await getDb();
  if (!db || amount === 0) return;
  await db
    .insert(sysConfigs)
    .values({ configKey: key, configValue: String(amount) })
    .onConflictDoUpdate({
      target: sysConfigs.configKey,
      set: {
        configValue: sql`CAST(CAST(COALESCE(${sysConfigs.configValue}, '0') AS INTEGER) + ${amount} AS TEXT)`,
      },
    });
}

export async function resetMonitorBudgetMonth(month: string): Promise<void> {
  const database = await getDb();
  if (!database) throw new Error("Budget database unavailable");
  const client = database.$client;
  // The month check and all resets must commit together across queue isolates.
  await client.batch([
    ...["firecrawl", "serper", "x"].map((name) => client.prepare(
      `INSERT INTO sysConfigs (configKey, configValue) VALUES (?, '0')
       ON CONFLICT(configKey) DO UPDATE SET configValue = '0'
       WHERE COALESCE((SELECT configValue FROM sysConfigs WHERE configKey = 'monitor_counters_month'), '') <> ?`,
    ).bind(`monitor_${name}_used_this_month`, month)),
    client.prepare(`INSERT INTO sysConfigs (configKey, configValue) VALUES ('monitor_counters_month', ?)
      ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue`).bind(month),
  ]);
}

export async function reserveSysConfigCredit(key: string, limitKey: string, defaultLimit: number): Promise<boolean> {
  const database = await getDb();
  if (!database) throw new Error("Budget database unavailable");
  const result = await database.$client.prepare(
    `UPDATE sysConfigs SET configValue = CAST(CAST(configValue AS INTEGER) + 1 AS TEXT)
     WHERE configKey = ? AND CAST(configValue AS INTEGER) <
       COALESCE((SELECT CAST(configValue AS INTEGER) FROM sysConfigs WHERE configKey = ?), ?)
     RETURNING configValue`,
  ).bind(key, limitKey, defaultLimit).first();
  return result !== null;
}

// ==================== Notification Config Helpers ====================
export async function listNotificationConfigs() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(notificationConfigs).orderBy(asc(notificationConfigs.id));
}

export async function upsertNotificationConfig(data: Partial<InsertNotificationConfig> & { channel: "feishu" | "telegram" | "email" }) {
  const db = await getDb();
  if (!db) return;
  const existing = await db.select().from(notificationConfigs).where(eq(notificationConfigs.channel, data.channel)).limit(1);
  if (existing.length > 0) {
    const updateSet: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (k !== "channel" && k !== "id" && v !== undefined) updateSet[k] = v;
    }
    if (Object.keys(updateSet).length > 0) {
      await db.update(notificationConfigs).set(updateSet).where(eq(notificationConfigs.id, existing[0].id));
    }
  } else {
    await db.insert(notificationConfigs).values(data as InsertNotificationConfig);
  }
}

// ==================== Notification Log Helpers ====================
export async function createNotificationLog(data: InsertNotificationLog) {
  const db = await getDb();
  if (!db) return;
  await db.insert(notificationLogs).values(data);
}

export async function findRecentNotificationLog(dedupKey: string, withinHours: number) {
  const db = await getDb();
  if (!db) return undefined;
  const cutoff = new Date(Date.now() - withinHours * 60 * 60 * 1000);
  const result = await db.select().from(notificationLogs)
    .where(and(
      eq(notificationLogs.dedupKey, dedupKey),
      eq(notificationLogs.success, true),
      gte(notificationLogs.createdAt, cutoff),
    ))
    .limit(1);
  return result[0];
}

export async function listNotificationLogs(filters?: { channel?: string; limit?: number; offset?: number }) {
  const db = await getDb();
  if (!db) return { data: [], total: 0 };
  const conditions = [];
  if (filters?.channel) conditions.push(eq(notificationLogs.channel, filters.channel as any));
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const [data, totalResult] = await Promise.all([
    db.select().from(notificationLogs).where(whereClause).orderBy(desc(notificationLogs.createdAt)).limit(filters?.limit || 50).offset(filters?.offset || 0),
    db.select({ count: count() }).from(notificationLogs).where(whereClause),
  ]);
  return { data, total: totalResult[0]?.count || 0 };
}

export async function listAlertsByBatchCollections(batchId: string) {
  const db = await getDb();
  if (!db) return [];
  return db.select({
    id: alerts.id, alertType: alerts.alertType, severity: alerts.severity,
    title: alerts.title, description: alerts.description,
    relatedPlatform: alerts.relatedPlatform, relatedQuestionId: alerts.relatedQuestionId,
  })
  .from(alerts)
  .innerJoin(collections, eq(alerts.relatedCollectionId, collections.id))
  .where(eq(collections.batchId, batchId))
  .orderBy(desc(alerts.createdAt));
}

// ==================== Global API Key by Name (Serper / Firecrawl / LLM providers) ====================
// Sentiment monitor stores Serper/Firecrawl keys as globalApiKeys rows (name = 'Serper' | 'Firecrawl').
export async function getGlobalApiKeyByName(name: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select()
    .from(globalApiKeys)
    .where(and(eq(globalApiKeys.name, name), eq(globalApiKeys.isActive, true)))
    .limit(1);
  return rows[0];
}

// ==================== Sentiment Monitor Helpers (Phase 1) ====================
export async function listMonitorKeywords(activeOnly = false) {
  const db = await getDb();
  if (!db) return [];
  if (activeOnly) {
    return db
      .select()
      .from(monitorKeywords)
      .where(eq(monitorKeywords.isActive, true))
      .orderBy(desc(monitorKeywords.priority), asc(monitorKeywords.id));
  }
  return db.select().from(monitorKeywords).orderBy(desc(monitorKeywords.priority), asc(monitorKeywords.id));
}

export async function upsertMonitorKeyword(data: InsertMonitorKeyword & { id?: number }) {
  const db = await getDb();
  if (!db) return;
  if (data.id) {
    await db
      .update(monitorKeywords)
      .set({
        keyword: data.keyword,
        keywordGroup: data.keywordGroup,
        searchFreq: data.searchFreq,
        isActive: data.isActive,
        priority: data.priority,
      })
      .where(eq(monitorKeywords.id, data.id));
  } else {
    await db.insert(monitorKeywords).values(data);
  }
}

export async function toggleMonitorKeyword(id: number, isActive: boolean) {
  const db = await getDb();
  if (!db) return;
  await db.update(monitorKeywords).set({ isActive }).where(eq(monitorKeywords.id, id));
}

export async function deleteMonitorKeyword(id: number) {
  const db = await getDb();
  if (!db) return;
  await db.delete(monitorKeywords).where(eq(monitorKeywords.id, id));
}

export async function listMonitorSourceRules() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(monitorSourceRules).orderBy(desc(monitorSourceRules.authorityLevel));
}

export async function getMonitorSourceRuleByDomain(domain: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select()
    .from(monitorSourceRules)
    .where(eq(monitorSourceRules.domain, domain))
    .limit(1);
  return rows[0];
}

// Dedup lookup: urlHash = sha256(normalized url)
export async function getMonitorArticleByUrlHash(urlHash: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select({ id: monitorArticles.id, url: monitorArticles.url })
    .from(monitorArticles)
    .where(eq(monitorArticles.urlHash, urlHash))
    .limit(1);
  return rows[0];
}

export async function getRecentMonitorArticleDuplicate(input: {
  contentHashes: string[];
  title?: string | null;
  /** Also match near-duplicates (simhash within 3 bits) first seen in the last 7 days. */
  simHash?: string | null;
}): Promise<{ id: number; url: string; match: "exact" | "similar" } | undefined> {
  const db = await getDb();
  if (!db) return undefined;
  const hashes = Array.from(new Set(input.contentHashes.filter(Boolean)));
  const duplicateConditions = [];
  if (hashes.length > 0) duplicateConditions.push(inArray(monitorArticles.contentHash, hashes));
  const title = input.title?.trim();
  if (title) duplicateConditions.push(eq(monitorArticles.title, title.slice(0, 512)));
  if (duplicateConditions.length > 0) {
    const retentionCutoff = Date.now() - MONITOR_RETENTION_DAYS * 86_400_000;
    const rows = await db
      .select({ id: monitorArticles.id, url: monitorArticles.url })
      .from(monitorArticles)
      .where(and(
        gte(monitorArticles.publishedAt, retentionCutoff),
        or(...duplicateConditions),
      ))
      .limit(1);
    if (rows[0]) return { ...rows[0], match: "exact" };
  }
  if (!input.simHash) return undefined;
  const near = await findSimilarMonitorArticle(input.simHash);
  return near ? { id: near.id, url: near.url, match: "similar" } : undefined;
}

/** Nearest article (simhash ≤ SIMHASH_MAX_DISTANCE bits) first seen in the last `days` days. */
export async function findSimilarMonitorArticle(hex: string, days = 7) {
  const db = await getDb();
  if (!db || !/^[0-9a-f]{16}$/.test(hex)) return undefined;
  const bands = simHashBands(hex);
  const rows = await db
    .select({ id: monitorArticles.id, url: monitorArticles.url, simHash: monitorArticles.simHash })
    .from(monitorArticles)
    .where(and(
      gte(monitorArticles.firstSeenAt, Date.now() - days * 86_400_000),
      sql`${monitorArticles.simHash} IS NOT NULL`,
      or(...bands.map((band, i) => sql`substr(${monitorArticles.simHash}, ${i * 4 + 1}, 4) = ${band}`)),
    ))
    .orderBy(asc(monitorArticles.id))
    .limit(200);
  let best: { id: number; url: string; distance: number } | undefined;
  for (const row of rows) {
    if (!row.simHash) continue;
    const distance = hammingHex(hex, row.simHash);
    if (distance <= SIMHASH_MAX_DISTANCE && (!best || distance < best.distance)) best = { id: row.id, url: row.url, distance };
  }
  return best;
}

/** What the threat score and alert escalation need to know about a stored article. */
const ARTICLE_SPREAD_COLUMNS = {
  id: monitorArticles.id,
  url: monitorArticles.url,
  urlHash: monitorArticles.urlHash,
  title: monitorArticles.title,
  domain: monitorArticles.domain,
  sourcePlatform: monitorArticles.sourcePlatform,
  threatLevel: monitorArticles.threatLevel,
  similarCount: monitorArticles.similarCount,
  similarPlatforms: monitorArticles.similarPlatforms,
  authorName: monitorArticles.authorName,
  authorFollowers: monitorArticles.authorFollowers,
  authorVerified: monitorArticles.authorVerified,
  likeCount: monitorArticles.likeCount,
  commentCount: monitorArticles.commentCount,
  shareCount: monitorArticles.shareCount,
  viewCount: monitorArticles.viewCount,
  sentimentScore: monitorArticles.sentimentScore,
  relevance: monitorArticles.relevance,
  analysisSummary: monitorArticles.analysisSummary,
};

export async function listMonitorArticleSpread(urlHashes: string[]) {
  const db = await getDb();
  if (!db) return [];
  const rows = [];
  for (let i = 0; i < urlHashes.length; i += 50) {
    rows.push(...await db.select(ARTICLE_SPREAD_COLUMNS).from(monitorArticles)
      .where(inArray(monitorArticles.urlHash, urlHashes.slice(i, i + 50))));
  }
  return rows;
}
export type MonitorArticleSpread = Awaited<ReturnType<typeof listMonitorArticleSpread>>[number];

/**
 * Count one more copy (another URL with the same or nearly the same text) against an article and
 * return its spread fields for alert escalation.
 */
export async function foldSimilarIntoMonitorArticle(id: number, copyPlatform: string, at = Date.now()) {
  const db = await getDb();
  if (!db) return undefined;
  const [current] = await db
    .select({ similarPlatforms: monitorArticles.similarPlatforms })
    .from(monitorArticles)
    .where(eq(monitorArticles.id, id))
    .limit(1);
  if (!current) return undefined;
  const platforms = Array.isArray(current.similarPlatforms) ? (current.similarPlatforms as string[]) : [];
  if (copyPlatform && !platforms.includes(copyPlatform)) platforms.push(copyPlatform);
  const [row] = await db
    .update(monitorArticles)
    .set({
      similarCount: sql`COALESCE(${monitorArticles.similarCount}, 0) + 1`,
      lastSimilarAt: at,
      similarPlatforms: platforms.slice(0, 20),
    })
    .where(eq(monitorArticles.id, id))
    .returning(ARTICLE_SPREAD_COLUMNS);
  return row;
}

export async function createMonitorArticle(data: InsertMonitorArticle) {
  const db = await getDb();
  if (!db) return null;
  const [result] = await db
    .insert(monitorArticles)
    .values(data)
    .onConflictDoNothing()
    .returning({ id: monitorArticles.id });
  return result?.id ?? null;
}

export async function updateMonitorArticle(id: number, data: Partial<InsertMonitorArticle>) {
  const db = await getDb();
  if (!db) return;
  await db.update(monitorArticles).set(data).where(eq(monitorArticles.id, id));
}

export async function listMonitorWebArticlesForFreshnessAudit(input: {
  afterId: number;
  firstSeenAfter: number;
  limit: number;
}) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: monitorArticles.id,
      url: monitorArticles.url,
      publishedAt: monitorArticles.publishedAt,
    })
    .from(monitorArticles)
    .where(and(
      eq(monitorArticles.sourcePlatform, "web"),
      gte(monitorArticles.firstSeenAt, input.firstSeenAfter),
      sql`${monitorArticles.id} > ${Math.max(0, input.afterId)}`,
    ))
    .orderBy(asc(monitorArticles.id))
    .limit(Math.max(1, Math.min(20, input.limit)));
}

export async function deleteMonitorArticleForFreshnessAudit(id: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const rows = await db
    .delete(monitorArticles)
    .where(eq(monitorArticles.id, id))
    .returning({ id: monitorArticles.id });
  return rows.length > 0;
}

// Full detail incl. contentMd + joined source stance/authority.
export async function getMonitorArticleById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(monitorArticles).where(eq(monitorArticles.id, id)).limit(1);
  const article = rows[0];
  if (!article) return undefined;
  const rule = article.domain ? await getMonitorSourceRuleByDomain(article.domain) : undefined;
  return { ...article, stance: rule?.stance ?? null, authorityLevel: rule?.authorityLevel ?? null };
}

/** Stored articles whose analysis failed: first seen after `sinceMs`, but not in the last half hour. */
export async function listUnanalyzedArticleIds(sinceMs: number, limit: number): Promise<number[]> {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ id: monitorArticles.id })
    .from(monitorArticles)
    .where(and(
      isNull(monitorArticles.analyzedAt),
      isNotNull(monitorArticles.contentMd),
      gte(monitorArticles.firstSeenAt, sinceMs),
      lte(monitorArticles.firstSeenAt, Date.now() - 30 * 60_000),
    ))
    .orderBy(desc(monitorArticles.id))
    .limit(limit);
  return rows.map((row) => row.id);
}

// List for the table — skips the big contentMd field (mirrors listCollections), leftJoins stance.
export async function listMonitorArticles(filters?: {
  threatLevel?: string;
  stance?: string;
  relevance?: string;
  sourcePlatform?: string;
  focus?: boolean; // default view: only high+medium (hide low/irrelevant noise)
  startTime?: number;
  endTime?: number;
  sort?: "time" | "collected" | "threat" | "sentiment" | "spread"; // default 'time' = publishedAt DESC (最新发布在上)
  limit?: number;
  offset?: number;
}) {
  const db = await getDb();
  if (!db) return { data: [], total: 0 };
  const now = Date.now();
  const retentionCutoff = now - MONITOR_RETENTION_DAYS * 86_400_000;
  const conditions = [
    gte(monitorArticles.publishedAt, retentionCutoff),
    lte(monitorArticles.publishedAt, now + 86_400_000),
  ];
  if (filters?.threatLevel) conditions.push(eq(monitorArticles.threatLevel, filters.threatLevel as any));
  if (filters?.sourcePlatform) conditions.push(eq(monitorArticles.sourcePlatform, filters.sourcePlatform));
  if (filters?.relevance) conditions.push(eq(monitorArticles.relevance, filters.relevance as any));
  else if (filters?.focus) conditions.push(inArray(monitorArticles.relevance, ["high", "medium"] as any));
  if (filters?.startTime) conditions.push(gte(monitorArticles.publishedAt, filters.startTime));
  if (filters?.endTime) conditions.push(lte(monitorArticles.publishedAt, filters.endTime));
  if (filters?.stance) conditions.push(eq(monitorSourceRules.stance, filters.stance as any));
  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const listSelect = {
    id: monitorArticles.id,
    url: monitorArticles.url,
    domain: monitorArticles.domain,
    title: monitorArticles.title,
    publishedAt: monitorArticles.publishedAt,
    firstSeenAt: monitorArticles.firstSeenAt,
    fetchEngine: monitorArticles.fetchEngine,
    fetchStatus: monitorArticles.fetchStatus,
    fetchCostUsd: monitorArticles.fetchCostUsd,
    sourcePlatform: monitorArticles.sourcePlatform,
    matchedKeywords: monitorArticles.matchedKeywords,
    sentimentScore: monitorArticles.sentimentScore,
    relevance: monitorArticles.relevance,
    relevanceReason: monitorArticles.relevanceReason,
    threatLevel: monitorArticles.threatLevel,
    analysisSummary: monitorArticles.analysisSummary,
    analyzedAt: monitorArticles.analyzedAt,
    costUsd: monitorArticles.costUsd,
    archived: monitorArticles.archived,
    authorName: monitorArticles.authorName,
    authorFollowers: monitorArticles.authorFollowers,
    authorVerified: monitorArticles.authorVerified,
    likeCount: monitorArticles.likeCount,
    commentCount: monitorArticles.commentCount,
    shareCount: monitorArticles.shareCount,
    viewCount: monitorArticles.viewCount,
    similarCount: monitorArticles.similarCount,
    similarPlatforms: monitorArticles.similarPlatforms,
    stance: monitorSourceRules.stance,
    authorityLevel: monitorSourceRules.authorityLevel,
  };
  // Sort: 'time' 最新发布在上(default) | 'collected' 最新入库在上 | 'threat' 威胁降序 | 'sentiment' 最负面在上.
  // Publication time, not ingestion time, by default: backfills (e.g. 百分点's first two-day import)
  // otherwise bury today's posts under yesterday's.
  const orderBy =
    filters?.sort === "threat"
      ? [
          sql`${monitorArticles.threatLevel} IS NULL`,
          sql`CASE ${monitorArticles.threatLevel} WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`,
          desc(monitorArticles.publishedAt),
        ]
      : filters?.sort === "sentiment"
        ? [sql`${monitorArticles.sentimentScore} IS NULL`, asc(monitorArticles.sentimentScore), desc(monitorArticles.publishedAt)]
        : filters?.sort === "collected"
          ? [desc(monitorArticles.firstSeenAt)]
          : filters?.sort === "spread"
            ? [
                desc(sql`COALESCE(${monitorArticles.similarCount}, 0)`),
                desc(sql`COALESCE(${monitorArticles.commentCount}, 0) + COALESCE(${monitorArticles.shareCount}, 0)`),
                desc(monitorArticles.publishedAt),
              ]
          : [desc(monitorArticles.publishedAt), desc(monitorArticles.firstSeenAt)];
  const [data, totalResult] = await Promise.all([
    db
      .select(listSelect)
      .from(monitorArticles)
      .leftJoin(monitorSourceRules, eq(monitorArticles.domain, monitorSourceRules.domain))
      .where(whereClause)
      .orderBy(...orderBy)
      .limit(filters?.limit || 50)
      .offset(filters?.offset || 0),
    db
      .select({ count: count() })
      .from(monitorArticles)
      .leftJoin(monitorSourceRules, eq(monitorArticles.domain, monitorSourceRules.domain))
      .where(whereClause),
  ]);
  return { data, total: totalResult[0]?.count || 0 };
}

export async function getMonitorStats() {
  const db = await getDb();
  if (!db) return null;
  const now = Date.now();
  const dayStart = now - 24 * 60 * 60 * 1000;
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;
  const monthStart = now - 30 * 24 * 60 * 60 * 1000;

  const [qualityRows, threatDist, engineRows, sourceRows] = await Promise.all([
    db
      .select({
        total: count(),
        todayNew: sql<number>`SUM(CASE WHEN ${monitorArticles.publishedAt} >= ${dayStart} THEN 1 ELSE 0 END)`,
        weekTotal: sql<number>`SUM(CASE WHEN ${monitorArticles.publishedAt} >= ${weekStart} THEN 1 ELSE 0 END)`,
        highThreat: sql<number>`SUM(CASE WHEN ${monitorArticles.threatLevel} = 'high' THEN 1 ELSE 0 END)`,
        focused: sql<number>`SUM(CASE WHEN ${monitorArticles.relevance} IN ('high', 'medium') THEN 1 ELSE 0 END)`,
        fullText: sql<number>`SUM(CASE WHEN ${monitorArticles.fetchStatus} = 'full' THEN 1 ELSE 0 END)`,
        analyzed: sql<number>`SUM(CASE WHEN ${monitorArticles.analyzedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        analysisCost: sql<string>`COALESCE(SUM(${monitorArticles.costUsd}), 0)`,
        fetchCost: sql<string>`COALESCE(SUM(${monitorArticles.fetchCostUsd}), 0)`,
      })
      .from(monitorArticles)
      .where(gte(monitorArticles.publishedAt, monthStart)),
    db
      .select({ threatLevel: monitorArticles.threatLevel, c: count() })
      .from(monitorArticles)
      .where(gte(monitorArticles.publishedAt, monthStart))
      .groupBy(monitorArticles.threatLevel),
    db
      .select({ engine: monitorArticles.fetchEngine, c: count() })
      .from(monitorArticles)
      .where(gte(monitorArticles.publishedAt, monthStart))
      .groupBy(monitorArticles.fetchEngine),
    db
      .select({
        src: monitorArticles.sourcePlatform,
        c: count(),
        focused: sql<number>`SUM(CASE WHEN ${monitorArticles.relevance} IN ('high', 'medium') THEN 1 ELSE 0 END)`,
        fullText: sql<number>`SUM(CASE WHEN ${monitorArticles.fetchStatus} = 'full' THEN 1 ELSE 0 END)`,
        analyzed: sql<number>`SUM(CASE WHEN ${monitorArticles.analyzedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
        lastSeenAt: sql<number>`MAX(${monitorArticles.firstSeenAt})`,
      })
      .from(monitorArticles)
      .where(gte(monitorArticles.publishedAt, monthStart))
      .groupBy(monitorArticles.sourcePlatform),
  ]);
  const quality = qualityRows[0];

  const threatDistribution: Record<string, number> = {};
  for (const r of threatDist) threatDistribution[r.threatLevel ?? "unanalyzed"] = r.c;
  const engineDistribution: Record<string, number> = {};
  for (const r of engineRows) engineDistribution[r.engine ?? "unknown"] = r.c;
  const sourceDistribution: Record<string, number> = {};
  for (const r of sourceRows) sourceDistribution[r.src ?? "unknown"] = r.c;

  const total = Number(quality?.total || 0);
  const focused = Number(quality?.focused || 0);
  const fullText = Number(quality?.fullText || 0);
  const analyzed = Number(quality?.analyzed || 0);
  const rate = (value: number, denominator = total) => denominator > 0
    ? Math.round((value / denominator) * 1000) / 10
    : 0;
  const sourceQuality = sourceRows.map((row) => {
    const sourceTotal = Number(row.c || 0);
    return {
      sourcePlatform: row.src ?? "unknown",
      total: sourceTotal,
      focused: Number(row.focused || 0),
      focusRate: rate(Number(row.focused || 0), sourceTotal),
      fullTextRate: rate(Number(row.fullText || 0), sourceTotal),
      analysisRate: rate(Number(row.analyzed || 0), sourceTotal),
      lastSeenAt: Number(row.lastSeenAt || 0),
    };
  });
  const monthAnalysisCostUsd = Number(quality?.analysisCost || 0);
  const monthFetchCostUsd = Number(quality?.fetchCost || 0);
  return {
    total,
    todayNew: Number(quality?.todayNew || 0),
    weekTotal: Number(quality?.weekTotal || 0),
    highThreat: Number(quality?.highThreat || 0),
    focused,
    focusRate: rate(focused),
    fullText,
    fullTextRate: rate(fullText),
    analyzed,
    analysisRate: rate(analyzed),
    threatDistribution,
    engineDistribution,
    sourceDistribution,
    sourceQuality,
    monthAnalysisCostUsd,
    monthFetchCostUsd,
    monthCostUsd: Math.round((monthAnalysisCostUsd + monthFetchCostUsd) * 1_000_000) / 1_000_000,
  };
}

// ==================== Monitor Reports (舆情周报/月报) ====================
// Regeneration = overwrite: unique (reportType, reportPeriod).
export async function upsertMonitorReport(data: InsertMonitorReport): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db
    .insert(monitorReports)
    .values(data)
    .onConflictDoUpdate({
      target: [monitorReports.reportType, monitorReports.reportPeriod],
      set: {
        periodStart: data.periodStart,
        periodEnd: data.periodEnd,
        reportData: data.reportData,
        generatedAt: data.generatedAt,
      },
    });
}

export async function listMonitorReports(limit = 50) {
  const db = await getDb();
  if (!db) return [];
  // List view skips the heavy reportData payload; detail comes from getMonitorReportById.
  return db
    .select({
      id: monitorReports.id,
      reportType: monitorReports.reportType,
      reportPeriod: monitorReports.reportPeriod,
      periodStart: monitorReports.periodStart,
      periodEnd: monitorReports.periodEnd,
      generatedAt: monitorReports.generatedAt,
      createdAt: monitorReports.createdAt,
    })
    .from(monitorReports)
    // Newest generated first (as on the GEO and 行业 report pages): a report just made — e.g. last
    // month's 月报 — is at the top and opens by default after a reload.
    .orderBy(desc(monitorReports.generatedAt), desc(monitorReports.id))
    .limit(limit);
}

export async function getMonitorReportById(id: number) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db.select().from(monitorReports).where(eq(monitorReports.id, id)).limit(1);
  return rows[0];
}

export async function getMonitorReportByPeriod(reportType: "weekly" | "monthly", reportPeriod: string) {
  const db = await getDb();
  if (!db) return undefined;
  const rows = await db
    .select()
    .from(monitorReports)
    .where(and(eq(monitorReports.reportType, reportType), eq(monitorReports.reportPeriod, reportPeriod)))
    .limit(1);
  return rows[0];
}
