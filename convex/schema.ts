import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

const cleanupStatus = v.union(
  v.literal('idle'),
  v.literal('cleaning'),
  v.literal('complete'),
  v.literal('error')
)

const cleanupEngine = v.union(v.literal('openai'), v.null())
const nullableString = v.union(v.string(), v.null())
const nullableNumber = v.union(v.number(), v.null())

export default defineSchema({
  users: defineTable({
    clerkUserId: v.optional(v.string()),
    tokenIdentifier: v.string(),
    subject: v.string(),
    issuer: v.string(),
    name: nullableString,
    email: nullableString,
    imageUrl: nullableString,
    createdAt: v.string(),
    updatedAt: v.string(),
    deletedAt: v.optional(nullableString)
  })
    .index('by_clerkUserId', ['clerkUserId'])
    .index('by_tokenIdentifier', ['tokenIdentifier']),
  conversations: defineTable({
    ownerUserId: v.optional(v.id('users')),
    ownerTokenIdentifier: v.optional(v.string()),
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
    createdAt: v.string(),
    updatedAt: v.string()
  })
    .index('by_conversationId', ['conversationId'])
    .index('by_updatedAt', ['updatedAt'])
    .index('by_ownerTokenIdentifier_and_conversationId', [
      'ownerTokenIdentifier',
      'conversationId'
    ])
    .index('by_ownerTokenIdentifier_and_updatedAt', ['ownerTokenIdentifier', 'updatedAt'])
})
