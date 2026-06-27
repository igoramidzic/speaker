import { httpRouter } from 'convex/server'
import { Webhook } from 'svix'
import { internal } from './_generated/api'
import { env, httpAction } from './_generated/server'

type ClerkEmailAddress = {
  id?: string
  email_address?: string
}

type ClerkUserData = {
  id?: string
  first_name?: string | null
  last_name?: string | null
  username?: string | null
  image_url?: string | null
  profile_image_url?: string | null
  primary_email_address_id?: string | null
  email_addresses?: ClerkEmailAddress[]
}

type ClerkWebhookEvent = {
  type?: string
  data?: ClerkUserData
}

function webhookHeaders(req: Request): Record<string, string> | null {
  const svixId = req.headers.get('svix-id')
  const svixTimestamp = req.headers.get('svix-timestamp')
  const svixSignature = req.headers.get('svix-signature')

  if (!svixId || !svixTimestamp || !svixSignature) {
    return null
  }

  return {
    'svix-id': svixId,
    'svix-timestamp': svixTimestamp,
    'svix-signature': svixSignature
  }
}

function cleanString(value: string | null | undefined): string | null {
  const cleaned = value?.trim()
  return cleaned || null
}

function primaryEmail(user: ClerkUserData): string | null {
  const emailAddresses = user.email_addresses ?? []
  const primaryEmailAddress = emailAddresses.find(
    (emailAddress) => emailAddress.id === user.primary_email_address_id
  )

  return cleanString(primaryEmailAddress?.email_address ?? emailAddresses[0]?.email_address)
}

function displayName(user: ClerkUserData): string | null {
  const fullName = [user.first_name, user.last_name]
    .map(cleanString)
    .filter(Boolean)
    .join(' ')
    .trim()

  return fullName || null
}

function imageUrl(user: ClerkUserData): string | null {
  return cleanString(user.image_url) ?? cleanString(user.profile_image_url)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json'
    }
  })
}

const http = httpRouter()

http.route({
  path: '/clerk-users-webhook',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const secret = env.CLERK_WEBHOOK_SECRET
    if (!secret) {
      return jsonResponse({ error: 'Webhook secret is not configured.' }, 500)
    }

    const headers = webhookHeaders(req)
    if (!headers) {
      return jsonResponse({ error: 'Missing Svix signature headers.' }, 400)
    }

    const payload = await req.text()
    let event: ClerkWebhookEvent

    try {
      event = new Webhook(secret).verify(payload, headers) as ClerkWebhookEvent
    } catch {
      return jsonResponse({ error: 'Invalid webhook signature.' }, 400)
    }

    const eventType = event.type ?? 'unknown'
    const user = event.data ?? {}
    const clerkUserId = cleanString(user.id)

    if (!clerkUserId) {
      return jsonResponse({ error: 'Missing Clerk user id.' }, 400)
    }

    if (eventType === 'user.created' || eventType === 'user.updated') {
      const email = primaryEmail(user)
      await ctx.runMutation(internal.users.upsertFromClerkWebhook, {
        clerkUserId,
        name: displayName(user),
        email,
        imageUrl: imageUrl(user)
      })
      return jsonResponse({ ok: true })
    }

    if (eventType === 'user.deleted') {
      await ctx.runMutation(internal.users.markDeletedFromClerkWebhook, {
        clerkUserId
      })
      return jsonResponse({ ok: true })
    }

    return jsonResponse({ ok: true, ignored: true })
  })
})

export default http
