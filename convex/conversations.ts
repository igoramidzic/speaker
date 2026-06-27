import { v } from 'convex/values'
import { mutation, query } from './_generated/server'
import { requireCurrentUser } from './users'

const cleanupStatus = v.union(
  v.literal('idle'),
  v.literal('cleaning'),
  v.literal('complete'),
  v.literal('error')
)

const cleanupEngine = v.union(v.literal('openai'), v.null())
const nullableString = v.union(v.string(), v.null())
const nullableNumber = v.union(v.number(), v.null())

const conversationFields = {
  conversationId: v.string(),
  rawTranscript: v.string(),
  cleanedTranscript: v.string(),
  cleanupStatus,
  cleanupEngine,
  cleanupError: nullableString,
  cleanupModel: nullableString,
  cleanupStartedAt: nullableString,
  cleanupCompletedAt: nullableString,
  cleanupDurationMs: nullableNumber,
  cleanupRequestDurationMs: nullableNumber,
  transcriptionFinalizationDurationMs: nullableNumber,
  recordingStartedAt: nullableString,
  recordingStoppedAt: nullableString,
  recordingDurationMs: v.number(),
  recordingSizeBytes: v.number(),
  recordingMimeType: nullableString,
  createdAt: v.string()
}

export const listRecent = query({
  args: {
    limit: v.optional(v.number())
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
      throw new Error('Not authenticated')
    }

    const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 40)))
    const conversations = await ctx.db
      .query('conversations')
      .withIndex('by_ownerTokenIdentifier_and_updatedAt', (q) =>
        q.eq('ownerTokenIdentifier', identity.tokenIdentifier)
      )
      .order('desc')
      .take(limit)

    return conversations.map((conversation) => ({
      id: conversation.conversationId,
      rawTranscript: conversation.rawTranscript,
      cleanedTranscript: conversation.cleanedTranscript,
      cleanupStatus: conversation.cleanupStatus,
      cleanupEngine: conversation.cleanupEngine,
      cleanupError: conversation.cleanupError,
      cleanupModel: conversation.cleanupModel,
      cleanupStartedAt: conversation.cleanupStartedAt,
      cleanupCompletedAt: conversation.cleanupCompletedAt,
      cleanupDurationMs: conversation.cleanupDurationMs,
      cleanupRequestDurationMs: conversation.cleanupRequestDurationMs,
      transcriptionFinalizationDurationMs: conversation.transcriptionFinalizationDurationMs,
      recordingStartedAt: conversation.recordingStartedAt,
      recordingStoppedAt: conversation.recordingStoppedAt,
      recordingDurationMs: conversation.recordingDurationMs,
      recordingSizeBytes: conversation.recordingSizeBytes,
      recordingMimeType: conversation.recordingMimeType,
      createdAt: conversation.createdAt
    }))
  }
})

export const upsert = mutation({
  args: conversationFields,
  handler: async (ctx, args) => {
    const user = await requireCurrentUser(ctx)
    const now = new Date().toISOString()
    const existing = await ctx.db
      .query('conversations')
      .withIndex('by_ownerTokenIdentifier_and_conversationId', (q) =>
        q
          .eq('ownerTokenIdentifier', user.tokenIdentifier)
          .eq('conversationId', args.conversationId)
      )
      .unique()

    if (existing) {
      await ctx.db.patch(existing._id, {
        ...args,
        ownerUserId: user._id,
        ownerTokenIdentifier: user.tokenIdentifier,
        updatedAt: now
      })
      return existing._id
    }

    return await ctx.db.insert('conversations', {
      ...args,
      ownerUserId: user._id,
      ownerTokenIdentifier: user.tokenIdentifier,
      updatedAt: now
    })
  }
})
