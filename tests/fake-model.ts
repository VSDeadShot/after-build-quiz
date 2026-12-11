// Test helper (not a test file): a stand-in for $.model.complete. It records every request and
// answers from a script, one reply per call; a call past the end of the script fails the test.
import type { ModelCompleteRequest, ModelCompleteResult, ModelTextBlock, ModelUsage } from 'claude-code'

export const usageOf = (output = 900): ModelUsage => ({
  input_tokens: 5000, output_tokens: output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
})

export const answered = (text: string, output = 900): ModelCompleteResult => ({ isAnswered: true, text, usage: usageOf(output) })
export const apiError = (): ModelCompleteResult => ({
  isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usageOf(0),
})
export const emptyReply = (): ModelCompleteResult => ({ isAnswered: false, reason: 'empty-reply', usage: usageOf(40) })
export const aborted = (): ModelCompleteResult => ({ isAnswered: false, reason: 'aborted', usage: usageOf(0) })

// One scripted step: a result, an error to reject with, or a value that is no result at all.
export type Step = ModelCompleteResult | { rejects: string } | { garbage: unknown }

export const fakeModel = (...script: Step[]) => {
  const requests: ModelCompleteRequest[] = []
  const complete = async (request: ModelCompleteRequest): Promise<ModelCompleteResult> => {
    requests.push(request)
    const step = script[requests.length - 1]
    if (step === undefined) throw new Error(`fakeModel: unexpected call ${requests.length}`)
    if ('rejects' in step) throw new Error(step.rejects)
    if ('garbage' in step) return step.garbage as ModelCompleteResult
    return step
  }
  return { complete, requests }
}

// A text block exactly: `text`, and `cache: true` or nothing else. A message (`role`, `content`) is not one.
const isTextBlock = (block: unknown): block is ModelTextBlock => {
  if (typeof block !== 'object' || block === null || Array.isArray(block)) return false
  const fields = block as Record<string, unknown>
  return typeof fields.text === 'string' && (!('cache' in fields) || fields.cache === true) &&
    Object.keys(fields).every(key => key === 'text' || key === 'cache')
}

// The prompt's text blocks as the request sent them. The generator and the grader always send a list of
// text blocks: a string, or a list holding anything else (such as a message with a role), fails the test.
export const blocksOf = (request: ModelCompleteRequest): readonly ModelTextBlock[] => {
  const prompt: unknown = request.prompt
  if (typeof prompt === 'string') throw new Error('expected prompt blocks, got a string')
  if (!Array.isArray(prompt) || !prompt.every(isTextBlock)) {
    throw new Error('expected text blocks only, got something else in the prompt (a message?)')
  }
  return prompt
}
