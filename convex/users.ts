import { v } from 'convex/values'
import { internalMutation, query, env, type MutationCtx, type QueryCtx } from './_generated/server'
import type { Doc } from './_generated/dataModel'

type CurrentUser = {
  id: string
  name: string | null
  email: string | null
}

function clerkIssuer(): string {
  const issuer = env.CLERK_JWT_ISSUER_DOMAIN?.trim().replace(/\/$/, '')
  if (!issuer) {
    throw new Error('CLERK_JWT_ISSUER_DOMAIN is not configured in Convex environment variables.')
  }

  return issuer
}

function clerkTokenIdentifier(clerkUserId: string): string {
  return `${clerkIssuer()}|${clerkUserId}`
}

function toCurrentUser(user: Doc<'users'>): CurrentUser {
  return {
    id: user._id,
    name: user.name,
    email: user.email
  }
}

async function userByTokenIdentifier(
  ctx: QueryCtx | MutationCtx,
  tokenIdentifier: string
): Promise<Doc<'users'> | null> {
  return await ctx.db
    .query('users')
    .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', tokenIdentifier))
    .unique()
}

export async function requireCurrentUser(ctx: MutationCtx): Promise<Doc<'users'>> {
  const identity = await ctx.auth.getUserIdentity()
  if (!identity) {
    throw new Error('Not authenticated')
  }

  const user = await userByTokenIdentifier(ctx, identity.tokenIdentifier)

  if (!user || user.deletedAt) {
    throw new Error('Authenticated user has not been provisioned by the Clerk webhook.')
  }

  return user
}

export const current = query({
  args: {},
  handler: async (ctx): Promise<CurrentUser | null> => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
      return null
    }

    const user = await userByTokenIdentifier(ctx, identity.tokenIdentifier)

    return user && !user.deletedAt ? toCurrentUser(user) : null
  }
})

export const upsertFromClerkWebhook = internalMutation({
  args: {
    clerkUserId: v.string(),
    name: v.union(v.string(), v.null()),
    email: v.union(v.string(), v.null()),
    imageUrl: v.union(v.string(), v.null())
  },
  handler: async (ctx, args) => {
    const now = new Date().toISOString()
    const tokenIdentifier = clerkTokenIdentifier(args.clerkUserId)
    const existingByClerkUserId = await ctx.db
      .query('users')
      .withIndex('by_clerkUserId', (q) => q.eq('clerkUserId', args.clerkUserId))
      .unique()
    const existing = existingByClerkUserId ?? (await userByTokenIdentifier(ctx, tokenIdentifier))
    const nextProfile = {
      clerkUserId: args.clerkUserId,
      tokenIdentifier,
      subject: args.clerkUserId,
      issuer: clerkIssuer(),
      name: args.name,
      email: args.email,
      imageUrl: args.imageUrl,
      updatedAt: now,
      deletedAt: null
    }

    if (existing) {
      await ctx.db.patch(existing._id, nextProfile)
      return existing._id
    }

    const userId = await ctx.db.insert('users', {
      ...nextProfile,
      createdAt: now
    })
    return userId
  }
})

export const markDeletedFromClerkWebhook = internalMutation({
  args: {
    clerkUserId: v.string()
  },
  handler: async (ctx, args) => {
    const now = new Date().toISOString()
    const tokenIdentifier = clerkTokenIdentifier(args.clerkUserId)
    const existingByClerkUserId = await ctx.db
      .query('users')
      .withIndex('by_clerkUserId', (q) => q.eq('clerkUserId', args.clerkUserId))
      .unique()
    const existing = existingByClerkUserId ?? (await userByTokenIdentifier(ctx, tokenIdentifier))

    if (!existing) {
      return null
    }

    await ctx.db.patch(existing._id, {
      name: null,
      email: null,
      imageUrl: null,
      updatedAt: now,
      deletedAt: now
    })
    return existing._id
  }
})
