import { v } from 'convex/values'
import { action, env } from './_generated/server'

const TRANSCRIPTION_MODEL = 'gpt-realtime-whisper'
const CLIENT_SECRET_TTL_SECONDS = 10 * 60

type OpenAIRealtimeClientSecretBody = {
  value?: string
  expires_at?: number
  client_secret?: {
    value?: string
    expires_at?: number
  }
  session?: {
    id?: string
  }
  error?: {
    message?: string
  }
}

function cleanLanguage(language: string | undefined): string {
  const normalized = (language ?? 'en').trim().replace(/_/g, '-')
  const primaryLanguage = normalized.split('-')[0]
  return primaryLanguage || 'en'
}

function clientSecretValue(body: OpenAIRealtimeClientSecretBody): string | null {
  return body.value ?? body.client_secret?.value ?? null
}

function clientSecretExpiresAt(body: OpenAIRealtimeClientSecretBody): number | null {
  return body.expires_at ?? body.client_secret?.expires_at ?? null
}

async function createOpenAIRealtimeClientSecret(
  apiKey: string,
  language: string
): Promise<OpenAIRealtimeClientSecretBody> {
  const response = await fetch('https://api.openai.com/v1/realtime/client_secrets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      expires_after: {
        anchor: 'created_at',
        seconds: CLIENT_SECRET_TTL_SECONDS
      },
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: {
              type: 'audio/pcm',
              rate: 24000
            },
            transcription: {
              model: TRANSCRIPTION_MODEL,
              language
            }
          }
        }
      }
    })
  })

  const body = (await response.json().catch(() => null)) as OpenAIRealtimeClientSecretBody | null

  if (!response.ok) {
    throw new Error(body?.error?.message ?? `OpenAI realtime secret failed with status ${response.status}.`)
  }

  if (!body) {
    throw new Error('OpenAI returned an empty realtime client secret response.')
  }

  return body
}

export const createRealtimeTranscriptionSecret = action({
  args: {
    language: v.optional(v.string())
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
      throw new Error('Not authenticated')
    }

    const apiKey = env.OPENAI_API_KEY

    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured in Convex environment variables.')
    }

    const body = await createOpenAIRealtimeClientSecret(apiKey, cleanLanguage(args.language))
    const clientSecret = clientSecretValue(body)

    if (!clientSecret) {
      throw new Error('OpenAI did not return a realtime client secret.')
    }

    return {
      clientSecret,
      expiresAt: clientSecretExpiresAt(body),
      sessionId: body.session?.id ?? null
    }
  }
})
