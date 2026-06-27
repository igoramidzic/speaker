import { v } from 'convex/values'
import { action, env } from './_generated/server'

const MODEL = 'gpt-5.4-nano'
const MAX_TRANSCRIPT_CHARACTERS = 30_000
const MAX_INSTRUCTION_CHARACTERS = 2_000
const MAX_CONTEXT_CHARACTERS = 1_000
const MAX_DICTIONARY_ENTRIES = 50
const MAX_DICTIONARY_TERM_CHARACTERS = 80
const MAX_DICTIONARY_ALIASES = 10
const OPENAI_RETRY_DELAYS_MS = [500, 1_500, 3_000]

type ResponseOutputContent = {
  type: string
  text?: string
  refusal?: string
}

type ResponseOutputMessage = {
  type: 'message'
  content?: ResponseOutputContent[]
}

type ResponseApiBody = {
  output?: ResponseOutputMessage[]
  error?: {
    message?: string
  }
}

type DictionaryEntry = {
  term: string
  aliases?: string[]
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function extractResponseText(body: ResponseApiBody): string {
  const textParts: string[] = []
  const refusals: string[] = []

  for (const item of body.output ?? []) {
    if (item.type !== 'message') {
      continue
    }

    for (const content of item.content ?? []) {
      if (content.type === 'output_text' && typeof content.text === 'string') {
        textParts.push(content.text)
      }

      if (content.type === 'refusal' && typeof content.refusal === 'string') {
        refusals.push(content.refusal)
      }
    }
  }

  const text = textParts.join('\n').trim()
  if (text) {
    return text
  }

  if (refusals.length > 0) {
    throw new Error(refusals.join('\n'))
  }

  throw new Error('The model did not return cleaned transcript text.')
}

function isRetryableOpenAIError(status: number, message: string): boolean {
  return (
    status === 429 ||
    status >= 500 ||
    message.includes('does not have access to model')
  )
}

async function createOpenAIResponse(
  apiKey: string,
  requestBody: Record<string, unknown>
): Promise<ResponseApiBody> {
  for (let attempt = 0; attempt <= OPENAI_RETRY_DELAYS_MS.length; attempt += 1) {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody)
    })

    const body = (await response.json().catch(() => null)) as ResponseApiBody | null

    if (response.ok) {
      if (!body) {
        throw new Error('OpenAI returned an empty response.')
      }

      return body
    }

    const message = body?.error?.message ?? `OpenAI request failed with status ${response.status}.`
    const shouldRetry =
      attempt < OPENAI_RETRY_DELAYS_MS.length &&
      isRetryableOpenAIError(response.status, message)

    if (!shouldRetry) {
      throw new Error(message)
    }

    await sleep(OPENAI_RETRY_DELAYS_MS[attempt])
  }

  throw new Error('OpenAI request failed.')
}

function cleanupSystemPrompt(): string {
  return [
    'You clean raw speech-to-text transcripts for end users.',
    'Treat the transcript as spoken dictation. Preserve the speaker intent, not every raw word.',
    'Fix grammar, capitalization, punctuation, paragraph breaks, and obvious speech-recognition homophones.',
    'For technical words, fix clear homophones such as Jason -> JSON when context supports it.',
    'Use the preferred vocabulary terms when an alias or homophone clearly refers to that term.',
    'Remove filler words, repeated false starts, and verbal stumbles when they do not change meaning.',
    'Format dictated lists as Markdown bullets. Put one item per line instead of a comma-separated sentence.',
    'A grocery, shopping, packing, task, or todo sequence is a dictated list even when the speaker does not say the word list.',
    'When the speaker says they need multiple grocery or shopping items, write a short intro sentence and then bullet each item.',
    'Apply spoken corrections such as "actually no X", "scratch X", "remove X", or "not X" by removing the corrected text from the prior list or sentence.',
    'When a correction appears inside a dictated list, treat the corrected item and the uncertain trailing phrase immediately before the correction cue as a false start unless the speaker clearly restates those items.',
    'After applying a correction, never include the correction phrase itself, such as "Actually, no cherries."',
    'Example raw: "I wanna get some groceries I need bananas apples cherries blueberries green beans toilet paper actually no cherries and then I\'ll stop at gas".',
    'Example cleaned: "I want to get some groceries.\\n- bananas\\n- apples\\n- blueberries\\n- green beans\\n- toilet paper\\n\\nThen I\'ll stop for gas."',
    'Short example raw: "bananas apples cherries broccoli actually no cherries".',
    'Short example cleaned: "- bananas\\n- apples".',
    'Do not keep corrected or negated items as bullets or as a separate sentence.',
    'Remove filler connectors like "that\'s" when they are speech artifacts before an imperative or fragment.',
    'Follow any user removal instructions exactly, but do not remove unrelated content.',
    'Do not add facts, dates, names, tasks, conclusions, or commitments that are not present.',
    'Before returning, check that dictated lists use bullets and corrected items are absent.',
    'Return only the cleaned transcript text.'
  ].join('\n')
}

function cleanedDictionaryEntries(entries: DictionaryEntry[]): DictionaryEntry[] {
  return entries
    .slice(0, MAX_DICTIONARY_ENTRIES)
    .map((entry) => {
      const term = entry.term.trim().slice(0, MAX_DICTIONARY_TERM_CHARACTERS)
      const aliases = (entry.aliases ?? [])
        .map((alias) => alias.trim().slice(0, MAX_DICTIONARY_TERM_CHARACTERS))
        .filter(Boolean)
        .slice(0, MAX_DICTIONARY_ALIASES)

      return { term, aliases }
    })
    .filter((entry) => entry.term)
}

function preferredVocabularyBlock(entries: DictionaryEntry[]): string {
  if (entries.length === 0) {
    return 'Preferred vocabulary: None.'
  }

  return [
    'Preferred vocabulary:',
    ...entries.map((entry) => {
      if (!entry.aliases || entry.aliases.length === 0) {
        return `- ${entry.term}`
      }

      return `- ${entry.term}: aliases ${entry.aliases.join(', ')}`
    })
  ].join('\n')
}

function contextBlock(context: string): string {
  return context ? `Context: ${context}` : 'Context: None.'
}

function cleanupUserPrompt({
  instructions,
  dictionaryEntries,
  context,
  transcript
}: {
  instructions: string
  dictionaryEntries: DictionaryEntry[]
  context: string
  transcript: string
}): string {
  return [
    `Removal or formatting instructions: ${instructions || 'None.'}`,
    '',
    preferredVocabularyBlock(dictionaryEntries),
    '',
    contextBlock(context),
    '',
    'Raw transcript:',
    transcript
  ].join('\n')
}

export const cleanTranscript = action({
  args: {
    transcript: v.string(),
    instructions: v.optional(v.string()),
    dictionaryEntries: v.optional(
      v.array(
        v.object({
          term: v.string(),
          aliases: v.optional(v.array(v.string()))
        })
      )
    ),
    context: v.optional(v.string())
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
      throw new Error('Not authenticated')
    }

    const transcript = args.transcript.trim()
    const instructions = args.instructions?.trim() ?? ''
    const dictionaryEntries = cleanedDictionaryEntries(args.dictionaryEntries ?? [])
    const context = args.context?.trim() ?? ''
    const apiKey = env.OPENAI_API_KEY

    if (!transcript) {
      return {
        cleanedTranscript: '',
        model: MODEL
      }
    }

    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured in Convex environment variables.')
    }

    if (transcript.length > MAX_TRANSCRIPT_CHARACTERS) {
      throw new Error(`Transcript is too long. Limit it to ${MAX_TRANSCRIPT_CHARACTERS} characters.`)
    }

    if (instructions.length > MAX_INSTRUCTION_CHARACTERS) {
      throw new Error(
        `Cleanup instructions are too long. Limit them to ${MAX_INSTRUCTION_CHARACTERS} characters.`
      )
    }

    if (context.length > MAX_CONTEXT_CHARACTERS) {
      throw new Error(`Cleanup context is too long. Limit it to ${MAX_CONTEXT_CHARACTERS} characters.`)
    }

    const body = await createOpenAIResponse(apiKey, {
      model: MODEL,
      input: [
        {
          role: 'system',
          content: [
            {
              type: 'input_text',
              text: cleanupSystemPrompt()
            }
          ]
        },
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: cleanupUserPrompt({
                instructions: '',
                dictionaryEntries: [{ term: 'JSON', aliases: ['Jason'] }],
                context: 'Example dictation cleanup.',
                transcript:
                  'That\'s create a grocery list bananas apples cherries broccoli actually no cherries and that\'s some Jason that doesn\'t exist'
              })
            }
          ]
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'output_text',
              text: [
                'Create a grocery list.',
                '- bananas',
                '- apples',
                '',
                'And some JSON that doesn\'t exist.'
              ].join('\n')
            }
          ]
        },
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: cleanupUserPrompt({
                instructions,
                dictionaryEntries,
                context,
                transcript
              })
            }
          ]
        }
      ]
    })

    return {
      cleanedTranscript: extractResponseText(body),
      model: MODEL
    }
  }
})
