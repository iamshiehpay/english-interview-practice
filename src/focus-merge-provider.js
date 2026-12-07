import {CodexLanguageModel} from './codex-language.js';
import {AppError} from './domain.js';
import {focusMergeContract, focusMergeSchema} from './focus-merge-schema.js';
// Asks a real language model for Focus Point merge suggestions through its public JSON
// call, so no provider class changes: Codex takes the output schema as its third
// argument (json(instructions, context, schema, signal)); OpenAI, Claude and any other
// model with a json method take json(instructions, context, signal). Only the
// candidates' {id, text, categories} are sent. A failure is the operation's error.
export async function suggestFocusMerges(languageModel, {candidates, signal}) {
  const context = {candidates: candidates.map(({id, text, categories}) => ({id, text, categories: [...categories]}))};
  if (languageModel instanceof CodexLanguageModel) return languageModel.json(focusMergeContract, context, focusMergeSchema, signal);
  if (typeof languageModel.json === 'function') return languageModel.json(focusMergeContract, context, signal);
  throw new AppError('Focus Point merge suggestions are not supported by this provider', 501);
}
