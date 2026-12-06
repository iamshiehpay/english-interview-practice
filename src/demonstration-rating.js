import {dimensions} from './domain.js';
import {FakeLanguageModel} from './providers.js';

// Public demo only (ADR 0021): rates every dimension from the answer's length so the
// skill model has movement to show. It is deterministic and makes no call. The local
// fake keeps its fixed level 2, so `npm run evaluate` never sees these bands.
const DEMONSTRATION_WORD_BANDS = [{minWords: 40, level: 4}, {minWords: 15, level: 3}, {minWords: 0, level: 2}];

export class DemonstrationRatingModel extends FakeLanguageModel {
  async feedback({question, transcript, approvedEvidence = []}) {
    const base = await super.feedback({question, transcript, approvedEvidence});
    const words = transcript.trim().split(/\s+/).filter(Boolean).length;
    const level = DEMONSTRATION_WORD_BANDS.find(band => words >= band.minWords).level;
    const reason = `Demonstration rating from answer length only (${words} words); configure a model provider for substantive coaching.`;
    const reasonZh = `這只是依回答長度（${words} 個英文詞）給出的示範評分；請設定模型供應商以取得實質回饋。`;
    return {
      ratings: Object.fromEntries(dimensions.map(d => [d, {level, quote: base.ratings[d].quote, reason, reasonZh}])),
      strength: base.strength,
      priorityImprovement: {text: `Demonstration suggestion: ${base.priorityImprovement.text}`, textZh: `示範建議：${base.priorityImprovement.textZh}`, quote: base.priorityImprovement.quote}
    };
  }
  // The spec sets no demonstration wording for follow-ups, so they stay the fake's.
  async followUp(input) {
    return super.followUp(input);
  }
}
