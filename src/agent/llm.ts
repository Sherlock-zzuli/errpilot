import OpenAI from 'openai';
import type { Config } from '../types.js';

/**
 * Create an OpenAI-compatible chat client from errpilot's config.
 *
 * Only `apiKey` and `baseURL` are configured, so the client works with
 * OpenAI as well as DeepSeek, GLM (Zhipu) and any other provider exposing an
 * OpenAI-format Chat Completions API.
 */
export function createLLMClient(config: Config): OpenAI {
  return new OpenAI({
    apiKey: config.apiKey,
    baseURL: config.baseUrl,
  });
}
