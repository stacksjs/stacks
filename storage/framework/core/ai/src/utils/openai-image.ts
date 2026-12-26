import { DEFAULT_OPENAI_IMAGE_MODEL } from '../models'

export type OpenAIImageQuality = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'standard' | 'hd'

export interface OpenAIImageOptions {
  model?: string
  size?: string
  quality?: OpenAIImageQuality
  n?: number
  responseFormat?: 'url' | 'b64_json'
  style?: 'vivid' | 'natural'
}

/** The two quality levels DALL-E had, by the names GPT Image models use. */
const DALL_E_QUALITY: Partial<Record<OpenAIImageQuality, OpenAIImageQuality>> = { standard: 'medium', hd: 'high' }

/**
 * The parameters an image request sends for its model.
 *
 * GPT Image models refuse `response_format` and `style`, which only DALL-E
 * took, and always answer with base64. DALL-E is gone from OpenAI's own API but
 * not from every server that speaks it, so a `dall-e-*` model named explicitly
 * still gets the parameters it knows.
 */
export function openaiImageParameters(options: OpenAIImageOptions): Record<string, string | number> {
  const model = options.model ?? DEFAULT_OPENAI_IMAGE_MODEL
  const dallE = model.startsWith('dall-e')
  if (!dallE && options.responseFormat === 'url')
    throw new Error(`${model} always answers with base64 images: leave out responseFormat and read b64_json, not url.`)
  if (!dallE && options.style)
    throw new Error(`${model} takes no style parameter: describe the style in the prompt.`)

  const quality = options.quality && !dallE ? DALL_E_QUALITY[options.quality] ?? options.quality : options.quality
  return {
    model,
    ...(options.size ? { size: options.size } : {}),
    ...(quality ? { quality } : {}),
    ...(options.n ? { n: options.n } : {}),
    ...(dallE && options.responseFormat ? { response_format: options.responseFormat } : {}),
    ...(dallE && options.style ? { style: options.style } : {}),
  }
}
