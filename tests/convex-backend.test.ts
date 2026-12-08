import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STT_MODEL,
  DEFAULT_TRANSLATION_MODEL,
  getEffectivePlan,
  getPeriodKey,
  resolveConfiguredSttModel,
  resolveConfiguredTranslationModel,
} from '../convex/lib/plans';
import {
  buildTranslationUserPrompt,
  cleanLlmTranslation,
  computeTranslationCacheKey,
  isDedicatedSttModel,
  isLikelyHallucination,
  normalizeAudioFormat,
  parseDiarizedLlmResponse,
} from '../convex/lib/aiHelpers';

describe('Convex plans & quota helpers', () => {
  it('formats UTC YYYY-MM period keys', () => {
    expect(getPeriodKey(Date.UTC(2026, 0, 15))).toBe('2026-01');
    expect(getPeriodKey(Date.UTC(2026, 11, 8))).toBe('2026-12');
  });

  it('resolves effective plan across subscription states', () => {
    const now = Date.UTC(2026, 11, 8);
    const future = now + 86_400_000;
    const past = now - 86_400_000;

    expect(getEffectivePlan({ plan: 'free', subscriptionStatus: 'none' }, now)).toBe('free');
    expect(getEffectivePlan({ plan: 'pro', subscriptionStatus: 'active', currentPeriodEnd: future }, now)).toBe('pro');
    expect(getEffectivePlan({ plan: 'pro', subscriptionStatus: 'trialing', currentPeriodEnd: future }, now)).toBe('pro');
    expect(getEffectivePlan({ plan: 'pro', subscriptionStatus: 'active', currentPeriodEnd: past }, now)).toBe('free');
    expect(getEffectivePlan({ plan: 'unlimited', subscriptionStatus: 'canceled', currentPeriodEnd: future }, now)).toBe('unlimited');
    expect(getEffectivePlan({ plan: 'unlimited', subscriptionStatus: 'canceled', currentPeriodEnd: past }, now)).toBe('free');
    expect(getEffectivePlan({ plan: 'pro', subscriptionStatus: 'past_due', currentPeriodEnd: future }, now)).toBe('free');
  });

  it('resolves backend translation and STT models from env or hardcoded defaults', () => {
    expect(resolveConfiguredTranslationModel(undefined)).toBe(DEFAULT_TRANSLATION_MODEL);
    expect(resolveConfiguredTranslationModel('   ')).toBe(DEFAULT_TRANSLATION_MODEL);
    expect(resolveConfiguredTranslationModel('google/gemini-3.5-flash')).toBe('google/gemini-3.5-flash');
    expect(resolveConfiguredSttModel(undefined)).toBe(DEFAULT_STT_MODEL);
    expect(resolveConfiguredSttModel('   ')).toBe(DEFAULT_STT_MODEL);
    expect(resolveConfiguredSttModel('elevenlabs/scribe-v2')).toBe('elevenlabs/scribe-v2');
  });
});

describe('Convex AI & cache helpers', () => {
  it('computes deterministic normalized cache keys', async () => {
    const k1 = await computeTranslationCacheKey({
      sentence: '  それは本当ですか？ ',
      targetLang: 'EN',
      model: 'google/gemini-2.5-flash',
      ctx: { targetWord: '本当', contextBefore: ['  昨日聞いたんだけど  '] },
    });
    const k2 = await computeTranslationCacheKey({
      sentence: 'それは本当ですか？',
      targetLang: 'en',
      model: 'google/gemini-2.5-flash',
      ctx: { targetWord: '本当', contextBefore: ['昨日聞いたんだけど'] },
    });
    const k3 = await computeTranslationCacheKey({
      sentence: 'それは本当ですか？',
      targetLang: 'en',
      model: 'google/gemini-2.5-flash',
      ctx: { targetWord: '別', contextBefore: ['昨日聞いたんだけど'] },
    });

    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).toHaveLength(64);
  });

  it('builds contextual translation prompts and cleans LLM output', () => {
    const prompt = buildTranslationUserPrompt('行くよ', {
      showTitle: 'Frieren',
      contextBefore: ['準備できた？'],
      contextAfter: ['待って！'],
      targetWord: '行く',
    });
    expect(prompt).toContain('Show: Frieren');
    expect(prompt).toContain('Target line to translate:\n行くよ');
    expect(prompt).toContain('Target vocabulary word: 行く');

    expect(cleanLlmTranslation('Translation: "Let\'s go."')).toBe("Let's go.");
    expect(cleanLlmTranslation('「行くよ」')).toBe('行くよ');
  });

  it('parses diarized LLM responses and filters Whisper hallucinations', () => {
    expect(parseDiarizedLlmResponse('```json\n[{"speaker":1,"text":"おい"},{"speaker":2,"text":"なに？"}]\n```')).toEqual({
      text: 'おい\nなに？',
      segments: [
        { speaker: 1, text: 'おい' },
        { speaker: 2, text: 'なに？' },
      ],
    });

    expect(isDedicatedSttModel('openai/whisper-large-v3-turbo')).toBe(true);
    expect(isDedicatedSttModel('google/gemini-2.5-flash')).toBe(false);
    expect(normalizeAudioFormat('audio/ogg;codecs=opus')).toBe('ogg');
    expect(isLikelyHallucination('ご視聴ありがとうございました')).toBe(true);
    expect(isLikelyHallucination('ありがとうございます', 0.05)).toBe(false);
  });
});
