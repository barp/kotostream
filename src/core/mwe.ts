import type { Token, VocabEntry, WordStatus } from '../types';
import { buildReadingIndex, containsKanji, findVocabEntry, type ReadingIndex } from './tokenizer';

export type JlptLevel = 'N5' | 'N4' | 'N3' | 'N2' | 'N1';

export interface MweDefinition {
  /** Canonical dictionary form used as token baseForm and VocabEntry lookup key */
  baseForm: string;
  /** Full hiragana reading of the canonical form */
  reading: string;
  /** Concise English gloss for tooltips and popovers */
  meaning: string;
  /** JLPT level tag */
  jlpt: JlptLevel;
  /** Additional surface variants matched alongside baseForm */
  variants?: string[];
  /**
   * When true, also matches any conjugated tail token whose baseForm completes
   * `baseForm` (or a listed `baseVariants` form), e.g. 手に入れた -> 手に入れる.
   */
  matchByLastBase?: boolean;
  /** Alternative baseForm strings accepted for `matchByLastBase` (e.g. kana/kanji forms) */
  baseVariants?: string[];
}

export interface CueDifficulty {
  kind: 'empty' | 'i+0' | '1T' | 'i+N';
  unknownTokens: Token[];
  learningTokens: Token[];
  leechTokens: Token[];
  oneTargetToken?: Token;
  knownRatio: number;
  totalWords: number;
  knownWords: number;
}

/** Expands adjective-style ない endings (e.g. わけがない / に違いない / 仕方がない). */
function expandAdjNai(...prefixes: string[]): string[] {
  const out: string[] = [];
  for (const p of prefixes) {
    out.push(
      `${p}ない`,
      `${p}なかった`,
      `${p}なく`,
      `${p}なくて`,
      `${p}なければ`,
      `${p}ないです`,
      `${p}なかったです`,
      `${p}ありません`,
      `${p}ありませんでした`,
      `${p}ねえ`,
      `${p}ねぇ`,
      `${p}ないだろう`,
      `${p}ないでしょう`
    );
  }
  return out;
}

/** Expands ではない / じゃない copula-negative endings. */
function expandDewaNai(...stems: string[]): string[] {
  const out: string[] = [];
  for (const s of stems) {
    out.push(
      ...expandAdjNai(`${s}では`, `${s}じゃ`),
      `${s}でない`,
      `${s}でなかった`,
      `${s}でなく`,
      `${s}でなくて`
    );
  }
  return out;
}

/** Expands verb-stem negative endings (e.g. わけにはいか + ない / わけにはいき + ません). */
function expandVerbNai(pairs: Array<[naiStem: string, masuStem?: string]>): string[] {
  const out: string[] = [];
  for (const [naiStem, masuStem] of pairs) {
    out.push(
      `${naiStem}ない`,
      `${naiStem}なかった`,
      `${naiStem}なく`,
      `${naiStem}なくて`,
      `${naiStem}なければ`,
      `${naiStem}ず`,
      `${naiStem}ぬ`,
      `${naiStem}ん`,
      `${naiStem}ねえ`,
      `${naiStem}ねぇ`,
      `${naiStem}ないです`,
      `${naiStem}なかったです`
    );
    if (masuStem) {
      out.push(`${masuStem}ません`, `${masuStem}ませんでした`);
    }
  }
  return out;
}

/** Expands 〜ている progressive/resultative forms without swallowing bare non-progressive stems. */
function expandTeIru(...teStems: string[]): string[] {
  const out: string[] = [];
  for (const s of teStems) {
    out.push(
      `${s}いる`,
      `${s}いた`,
      `${s}いて`,
      `${s}いない`,
      `${s}いなかった`,
      `${s}います`,
      `${s}いました`,
      `${s}いません`,
      `${s}いませんでした`,
      `${s}る`,
      `${s}た`,
      `${s}ない`,
      `${s}なかった`,
      `${s}ます`,
      `${s}ました`
    );
  }
  return out;
}

/** Expands copula endings (だ / だった / です / でした / だろう / でしょう). */
function expandCopula(...stems: string[]): string[] {
  const out: string[] = [];
  for (const s of stems) {
    out.push(`${s}だ`, `${s}だった`, `${s}です`, `${s}でした`, `${s}だろう`, `${s}でしょう`);
  }
  return out;
}

/**
 * Curated dictionary of ~140 high-frequency Japanese multi-word expressions and
 * JLPT N5–N1 spoken grammar patterns that MeCab/Segmenter otherwise splits into
 * separate elementary tokens.
 */
export const MWE_PATTERNS: readonly MweDefinition[] = [
  // =========================================================================
  // 1. Modal, Epistemic & Logical Grammar Patterns
  // =========================================================================
  {
    baseForm: 'わけにはいかない',
    reading: 'わけにはいかない',
    meaning: 'cannot afford to; must not; cannot very well',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['わけにはいか', 'わけにはいき'],
      ['訳にはいか', '訳にはいき'],
      ['わけには行か', 'わけには行き'],
      ['訳には行か', '訳には行き'],
    ]),
  },
  {
    baseForm: 'わけではない',
    reading: 'わけではない',
    meaning: 'it does not mean that; not necessarily',
    jlpt: 'N3',
    variants: expandDewaNai('わけ', '訳'),
  },
  {
    baseForm: 'わけがない',
    reading: 'わけがない',
    meaning: 'there is no way that; impossible',
    jlpt: 'N3',
    variants: expandAdjNai('わけが', '訳が', 'わけは', '訳は'),
  },
  {
    baseForm: 'わけだ',
    reading: 'わけだ',
    meaning: 'no wonder; so that explains why; it means that',
    jlpt: 'N3',
    variants: expandCopula('わけ', '訳'),
  },
  {
    baseForm: 'というわけではない',
    reading: 'というわけではない',
    meaning: 'it is not that; does not necessarily mean',
    jlpt: 'N3',
    variants: expandDewaNai('というわけ', 'という訳', 'と言うわけ', 'と言う訳'),
  },
  {
    baseForm: 'というわけで',
    reading: 'というわけで',
    meaning: 'for that reason; therefore; so',
    jlpt: 'N3',
    variants: ['という訳で', 'と言うわけで', 'と言う訳で'],
  },
  {
    baseForm: 'というわけ',
    reading: 'というわけ',
    meaning: 'that is to say; the thing is',
    jlpt: 'N3',
    variants: ['という訳', 'と言うわけ', ...expandCopula('というわけ', 'という訳')],
  },
  {
    baseForm: 'かもしれない',
    reading: 'かもしれない',
    meaning: 'might; maybe; perhaps',
    jlpt: 'N4',
    variants: expandVerbNai([
      ['かもしれ', 'かもしれ'],
      ['かも知れ', 'かも知れ'],
    ]),
  },
  {
    baseForm: 'に違いない',
    reading: 'にちがいない',
    meaning: 'must be; no doubt; certainly',
    jlpt: 'N3',
    variants: expandAdjNai('に違い', 'にちがい'),
  },
  {
    baseForm: 'に相違ない',
    reading: 'にそういない',
    meaning: 'without a doubt; certainly (formal)',
    jlpt: 'N1',
    variants: expandAdjNai('に相違', 'にそうい'),
  },
  {
    baseForm: 'に決まっている',
    reading: 'にきまっている',
    meaning: 'must be; bound to; surely',
    jlpt: 'N3',
    variants: expandTeIru('に決まって', 'にきまって'),
  },
  {
    baseForm: 'はずがない',
    reading: 'はずがない',
    meaning: 'cannot possibly be; there is no way',
    jlpt: 'N3',
    variants: expandAdjNai('はずが', '筈が', 'はずは', '筈は'),
  },
  {
    baseForm: 'はずだ',
    reading: 'はずだ',
    meaning: 'should be; is expected to',
    jlpt: 'N4',
    variants: expandCopula('はず', '筈'),
  },
  {
    baseForm: 'つもりだ',
    reading: 'つもりだ',
    meaning: 'intend to; plan to',
    jlpt: 'N4',
    variants: expandCopula('つもり', '積もり'),
  },
  {
    baseForm: 'みたいだ',
    reading: 'みたいだ',
    meaning: 'looks like; seems like',
    jlpt: 'N4',
    variants: expandCopula('みたい'),
  },
  {
    baseForm: 'にすぎない',
    reading: 'にすぎない',
    meaning: 'nothing more than; merely',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['にすぎ', 'にすぎ'],
      ['に過ぎ', 'に過ぎ'],
    ]),
  },
  {
    baseForm: 'にほかならない',
    reading: 'にほかならない',
    meaning: 'nothing other than; none other than',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['にほかなら', 'にほかなり'],
      ['に他なら', 'に他なり'],
      ['に外なら', 'に外なり'],
    ]),
  },
  {
    baseForm: 'とは限らない',
    reading: 'とはかぎらない',
    meaning: 'not necessarily; not always',
    jlpt: 'N3',
    variants: expandVerbNai([
      ['とは限ら', 'とは限り'],
      ['とはかぎら', 'とはかぎり'],
    ]),
  },
  {
    baseForm: '恐れがある',
    reading: 'おそれがある',
    meaning: 'there is a risk/danger that',
    jlpt: 'N2',
    matchByLastBase: true,
    baseVariants: ['おそれがある', '虞がある'],
  },
  {
    baseForm: 'としか思えない',
    reading: 'としかおもえない',
    meaning: 'can only think that; seems like nothing but',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['としか思え', 'としか思え'],
      ['としかおもえ', 'としかおもえ'],
    ]),
  },
  {
    baseForm: 'ないことはない',
    reading: 'ないことはない',
    meaning: 'it is not that ... not; not impossible',
    jlpt: 'N2',
    variants: expandAdjNai('ないことは', 'ないことも', 'ない事は', 'ない事も'),
  },
  {
    baseForm: 'ようがない',
    reading: 'ようがない',
    meaning: 'there is no way to',
    jlpt: 'N2',
    variants: expandAdjNai('ようが', 'ようも', '様が'),
  },
  {
    baseForm: 'ざるを得ない',
    reading: 'ざるをえない',
    meaning: 'cannot help but; have no choice but to',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['ざるを得', 'ざるを得'],
      ['ざるをえ', 'ざるをえ'],
    ]),
  },
  {
    baseForm: 'を余儀なくされる',
    reading: 'をよぎなくされる',
    meaning: 'be forced to; have no choice but to',
    jlpt: 'N1',
    matchByLastBase: true,
    variants: ['を余儀なくされた', 'を余儀なくされている', 'を余儀なくされて', 'を余儀なくされます'],
  },
  {
    baseForm: 'しかない',
    reading: 'しかない',
    meaning: 'have no choice but to; nothing left but',
    jlpt: 'N3',
    variants: expandAdjNai('しか'),
  },
  {
    baseForm: 'ほかない',
    reading: 'ほかない',
    meaning: 'have no choice but to; only way is to',
    jlpt: 'N2',
    variants: expandAdjNai('ほか', '他', 'ほかに', 'ほかは'),
  },
  {
    baseForm: 'に越したことはない',
    reading: 'にこしたことはない',
    meaning: 'nothing is better than; it is best to',
    jlpt: 'N2',
    variants: expandAdjNai('に越したことは', 'にこしたことは', 'に越した事は'),
  },
  {
    baseForm: 'にかかっている',
    reading: 'にかかっている',
    meaning: 'depends on; rests on',
    jlpt: 'N2',
    variants: expandTeIru('にかかって', 'に掛かって'),
  },

  // =========================================================================
  // 2. Decision, Ability, Habit, Advice & Obligation
  // =========================================================================
  {
    baseForm: 'ことができる',
    reading: 'ことができる',
    meaning: 'can; be able to',
    jlpt: 'N5',
    matchByLastBase: true,
    baseVariants: ['ことが出来る', '事ができる', '事が出来る'],
  },
  {
    baseForm: 'ことがある',
    reading: 'ことがある',
    meaning: 'sometimes happens; have the experience of',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['事がある'],
  },
  {
    baseForm: 'ことにしている',
    reading: 'ことにしている',
    meaning: 'make it a rule/habit to',
    jlpt: 'N3',
    variants: expandTeIru('ことにして', '事にして'),
  },
  {
    baseForm: 'ことにする',
    reading: 'ことにする',
    meaning: 'decide to',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['事にする'],
  },
  {
    baseForm: 'ことになっている',
    reading: 'ことになっている',
    meaning: 'be scheduled/supposed to; it is the rule that',
    jlpt: 'N3',
    variants: expandTeIru('ことになって', '事になって'),
  },
  {
    baseForm: 'ことになる',
    reading: 'ことになる',
    meaning: 'it has been decided that; turns out that',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['事になる'],
  },
  {
    baseForm: 'ようにしている',
    reading: 'ようにしている',
    meaning: 'make a point of; try regularly to',
    jlpt: 'N3',
    variants: expandTeIru('ようにして', '様にして'),
  },
  {
    baseForm: 'ようにする',
    reading: 'ようにする',
    meaning: 'try to; make sure to',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['様にする'],
  },
  {
    baseForm: 'ようになっている',
    reading: 'ようになっている',
    meaning: 'be designed/set up so that; have come to',
    jlpt: 'N3',
    variants: expandTeIru('ようになって', '様になって'),
  },
  {
    baseForm: 'ようになる',
    reading: 'ようになる',
    meaning: 'come to; reach the point where',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['様になる'],
  },
  {
    baseForm: 'ようとする',
    reading: 'ようとする',
    meaning: 'try to; be about to',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: 'ほうがいい',
    reading: 'ほうがいい',
    meaning: 'had better; should',
    jlpt: 'N4',
    variants: [
      '方がいい',
      'ほうがよい',
      '方が良い',
      'ほうが良い',
      '方がよい',
      'ほうがいいです',
      '方がいいです',
      'ほうがよかった',
      '方がよかった',
      '方が良かった',
    ],
  },
  {
    baseForm: 'なければならない',
    reading: 'なければならない',
    meaning: 'must; have to',
    jlpt: 'N4',
    variants: [
      ...expandVerbNai([['なければなら', 'なければなり']]),
      ...expandVerbNai([['なきゃなら', 'なきゃなり']]),
    ],
  },
  {
    baseForm: 'なければいけない',
    reading: 'なければいけない',
    meaning: 'must; have to',
    jlpt: 'N4',
    variants: [
      ...expandVerbNai([['なければいけ', 'なければいけ']]),
      ...expandVerbNai([['なきゃいけ', 'なきゃいけ']]),
    ],
  },
  {
    baseForm: 'なくてもいい',
    reading: 'なくてもいい',
    meaning: 'do not have to; need not',
    jlpt: 'N5',
    variants: ['なくてもよい', 'なくてもいいです', 'なくてもよかった', 'なくても構わない', 'なくてもかまわない'],
  },
  {
    baseForm: 'てもいい',
    reading: 'てもいい',
    meaning: 'may; it is okay to',
    jlpt: 'N5',
    variants: ['てもよい', 'てもいいです', 'てもよかった', 'でもいい', 'でもよい', 'でもいいです'],
  },
  {
    baseForm: 'てはいけない',
    reading: 'てはいけない',
    meaning: 'must not; may not',
    jlpt: 'N5',
    variants: expandVerbNai([
      ['てはいけ', 'てはいけ'],
      ['ではいけ', 'ではいけ'],
      ['ちゃいけ', 'ちゃいけ'],
      ['じゃいけ', 'じゃいけ'],
    ]),
  },
  {
    baseForm: 'つつある',
    reading: 'つつある',
    meaning: 'be in the process of; gradually becoming',
    jlpt: 'N2',
    matchByLastBase: true,
    variants: ['つつあります', 'つつあった', 'つつありました', 'つつあって'],
  },

  // =========================================================================
  // 3. Concessive, Contrastive, Causal & Conditional Connectors
  // =========================================================================
  {
    baseForm: 'にもかかわらず',
    reading: 'にもかかわらず',
    meaning: 'in spite of; despite; regardless of',
    jlpt: 'N2',
    variants: ['にも関わらず', 'にも拘わらず', 'にも拘らず'],
  },
  {
    baseForm: 'それどころか',
    reading: 'それどころか',
    meaning: 'far from it; on the contrary',
    jlpt: 'N2',
  },
  {
    baseForm: 'どころではない',
    reading: 'どころではない',
    meaning: 'far from; not the time/place for',
    jlpt: 'N2',
    variants: expandDewaNai('どころ'),
  },
  {
    baseForm: 'どころか',
    reading: 'どころか',
    meaning: 'far from; let alone; not to mention',
    jlpt: 'N2',
  },
  {
    baseForm: 'ばかりか',
    reading: 'ばかりか',
    meaning: 'not only ... but also',
    jlpt: 'N2',
    variants: ['ばかりでなく', 'ばかりではなく'],
  },
  {
    baseForm: 'ばかりに',
    reading: 'ばかりに',
    meaning: 'simply because (leading to a regrettable result)',
    jlpt: 'N2',
  },
  {
    baseForm: 'おかげさまで',
    reading: 'おかげさまで',
    meaning: 'thanks to you; fortunately',
    jlpt: 'N4',
    variants: ['お陰様で', 'おかげ様で', 'お陰さまで'],
  },
  {
    baseForm: 'おかげで',
    reading: 'おかげで',
    meaning: 'thanks to; owing to',
    jlpt: 'N4',
    variants: ['お陰で', 'おかげだ', 'お陰だ', 'おかげです', 'お陰です'],
  },
  {
    baseForm: 'せいで',
    reading: 'せいで',
    meaning: 'because of (negative cause); due to',
    jlpt: 'N3',
    variants: ['所為で', 'せいだ', 'せいです', 'せいだった'],
  },
  {
    baseForm: 'せいか',
    reading: 'せいか',
    meaning: 'perhaps because; maybe due to',
    jlpt: 'N3',
    variants: ['所為か'],
  },
  {
    baseForm: 'からこそ',
    reading: 'からこそ',
    meaning: 'precisely because',
    jlpt: 'N3',
  },
  {
    baseForm: 'からには',
    reading: 'からには',
    meaning: 'now that; since',
    jlpt: 'N2',
  },
  {
    baseForm: 'だけあって',
    reading: 'だけあって',
    meaning: 'as expected of; precisely because',
    jlpt: 'N2',
    variants: ['だけのことはあって', 'だけのことはある'],
  },
  {
    baseForm: 'だけに',
    reading: 'だけに',
    meaning: 'precisely because; all the more',
    jlpt: 'N2',
  },
  {
    baseForm: 'ものだから',
    reading: 'ものだから',
    meaning: 'because (explaining a reason/excuse)',
    jlpt: 'N2',
    variants: ['もんだから', 'ものですから'],
  },
  {
    baseForm: 'ことだから',
    reading: 'ことだから',
    meaning: 'because (of someone’s typical character)',
    jlpt: 'N2',
    variants: ['事だから'],
  },
  {
    baseForm: 'くせに',
    reading: 'くせに',
    meaning: 'even though; despite (critical tone)',
    jlpt: 'N3',
    variants: ['癖に'],
  },
  {
    baseForm: 'わりに',
    reading: 'わりに',
    meaning: 'considering; for (unexpected proportion)',
    jlpt: 'N3',
    variants: ['割に', 'わりには', '割には'],
  },
  {
    baseForm: 'にしては',
    reading: 'にしては',
    meaning: 'for (someone/something); considering',
    jlpt: 'N3',
  },
  {
    baseForm: 'としても',
    reading: 'としても',
    meaning: 'even if; even supposing',
    jlpt: 'N3',
  },
  {
    baseForm: 'にしても',
    reading: 'にしても',
    meaning: 'even if; even considering',
    jlpt: 'N3',
    variants: ['にしろ', 'にせよ'],
  },
  {
    baseForm: 'としたら',
    reading: 'としたら',
    meaning: 'if; supposing that',
    jlpt: 'N3',
  },
  {
    baseForm: 'とすれば',
    reading: 'とすれば',
    meaning: 'if; assuming that',
    jlpt: 'N3',
    variants: ['とすると'],
  },
  {
    baseForm: 'それなのに',
    reading: 'それなのに',
    meaning: 'even so; and yet; despite that',
    jlpt: 'N4',
  },
  {
    baseForm: 'それにしても',
    reading: 'それにしても',
    meaning: 'even so; be that as it may; still',
    jlpt: 'N3',
  },
  {
    baseForm: 'それとも',
    reading: 'それとも',
    meaning: 'or; or else',
    jlpt: 'N4',
  },
  {
    baseForm: 'というのも',
    reading: 'というのも',
    meaning: 'because; the reason is that',
    jlpt: 'N2',
    variants: ['と言うのも'],
  },
  {
    baseForm: 'というのは',
    reading: 'というのは',
    meaning: 'what is called; meaning that',
    jlpt: 'N3',
    variants: ['と言うのは'],
  },
  {
    baseForm: 'というか',
    reading: 'というか',
    meaning: 'or rather; I mean',
    jlpt: 'N3',
    variants: ['と言うか', 'ていうか', 'ってか'],
  },
  {
    baseForm: 'というより',
    reading: 'というより',
    meaning: 'rather than; more ... than',
    jlpt: 'N3',
    variants: ['と言うより', 'というよりは', 'と言うよりは'],
  },
  {
    baseForm: 'といった',
    reading: 'といった',
    meaning: 'such as; like',
    jlpt: 'N2',
    variants: ['と言った'],
  },
  {
    baseForm: '言ってみれば',
    reading: 'いってみれば',
    meaning: 'so to speak; in a manner of speaking',
    jlpt: 'N2',
    variants: ['いってみれば'],
  },

  // =========================================================================
  // 4. Compound Particles & Postpositional Expressions
  // =========================================================================
  {
    baseForm: 'について',
    reading: 'について',
    meaning: 'about; concerning; regarding',
    jlpt: 'N4',
    variants: ['については', 'についても', 'についての', 'につき'],
  },
  {
    baseForm: 'にとって',
    reading: 'にとって',
    meaning: 'for; to (from someone’s perspective)',
    jlpt: 'N3',
    variants: ['にとっては', 'にとっても', 'にとっての'],
  },
  {
    baseForm: 'に対して',
    reading: 'にたいして',
    meaning: 'toward; against; in contrast to',
    jlpt: 'N3',
    variants: ['に対しては', 'に対しても', 'に対する', 'に対し', 'にたいして', 'にたいする'],
  },
  {
    baseForm: 'によって',
    reading: 'によって',
    meaning: 'by; due to; depending on',
    jlpt: 'N3',
    variants: ['によっては', 'によっても', 'による', 'により'],
  },
  {
    baseForm: 'を通じて',
    reading: 'をつうじて',
    meaning: 'through; via; throughout',
    jlpt: 'N2',
    variants: ['を通じた', 'を通じ', 'をつうじて'],
  },
  {
    baseForm: 'を通して',
    reading: 'をとおして',
    meaning: 'through; via; throughout',
    jlpt: 'N2',
    variants: ['を通した', 'を通し', 'をとおして'],
  },
  {
    baseForm: 'にあたって',
    reading: 'にあたって',
    meaning: 'on the occasion of; when',
    jlpt: 'N2',
    variants: ['に当たって', 'にあたり', 'に当たり'],
  },
  {
    baseForm: 'をめぐって',
    reading: 'をめぐって',
    meaning: 'concerning; over (a dispute/issue)',
    jlpt: 'N2',
    variants: ['を巡って', 'をめぐる', 'を巡る'],
  },
  {
    baseForm: 'を問わず',
    reading: 'をとわず',
    meaning: 'regardless of; irrespective of',
    jlpt: 'N2',
    variants: ['をとわず', 'は問わず', 'を問わずに'],
  },
  {
    baseForm: 'をきっかけに',
    reading: 'をきっかけに',
    meaning: 'triggered by; taking ... as an opportunity',
    jlpt: 'N3',
    variants: ['をきっかけとして', 'をきっかけにして', 'を契機に'],
  },
  {
    baseForm: 'をはじめ',
    reading: 'をはじめ',
    meaning: 'starting with; including ... and others',
    jlpt: 'N2',
    variants: ['を始め', 'をはじめとして', 'を始めとして', 'をはじめとする'],
  },
  {
    baseForm: 'を中心に',
    reading: 'をちゅうしんに',
    meaning: 'centered around; focusing on',
    jlpt: 'N3',
    variants: ['を中心として', 'を中心にして', 'を中心とする'],
  },
  {
    baseForm: 'をもとに',
    reading: 'をもとに',
    meaning: 'based on; on the basis of',
    jlpt: 'N2',
    variants: ['を基に', 'をもとにした', 'を基にした', 'をもとにして', 'を基にして'],
  },
  {
    baseForm: 'に基づいて',
    reading: 'にもとづいて',
    meaning: 'based on; in accordance with',
    jlpt: 'N2',
    variants: ['に基づく', 'に基づいた', 'に基づき', 'にもとづいて', 'にもとづく'],
  },
  {
    baseForm: 'に沿って',
    reading: 'にそって',
    meaning: 'along; in accordance with',
    jlpt: 'N2',
    variants: ['に沿った', 'に沿う', 'に沿い', 'にそって'],
  },
  {
    baseForm: 'に応じて',
    reading: 'におうじて',
    meaning: 'in accordance with; depending on',
    jlpt: 'N2',
    variants: ['に応じた', 'に応じ', 'におうじて'],
  },
  {
    baseForm: 'に従って',
    reading: 'にしたがって',
    meaning: 'in accordance with; as ... changes',
    jlpt: 'N2',
    variants: ['に従った', 'に従い', 'にしたがって', 'にしたがい'],
  },
  {
    baseForm: 'につれて',
    reading: 'につれて',
    meaning: 'as; in proportion to',
    jlpt: 'N3',
    variants: ['につれ', 'に連れて'],
  },
  {
    baseForm: 'とともに',
    reading: 'とともに',
    meaning: 'together with; as; at the same time as',
    jlpt: 'N2',
    variants: ['と共に'],
  },
  {
    baseForm: 'に伴って',
    reading: 'にともなって',
    meaning: 'accompanying; along with; as',
    jlpt: 'N2',
    variants: ['に伴う', 'に伴った', 'に伴い', 'にともなって', 'にともなう'],
  },
  {
    baseForm: 'に比べて',
    reading: 'にくらべて',
    meaning: 'compared to; in comparison with',
    jlpt: 'N4',
    variants: ['に比べ', 'にくらべて', 'にくらべ', 'に比べては'],
  },
  {
    baseForm: 'に関して',
    reading: 'にかんして',
    meaning: 'regarding; concerning; with respect to',
    jlpt: 'N3',
    variants: ['に関する', 'に関しての', 'に関し', 'にかんして', 'にかんする'],
  },
  {
    baseForm: 'において',
    reading: 'において',
    meaning: 'in; at; on (formal)',
    jlpt: 'N2',
    variants: ['においては', 'においても', 'における', 'におきまして'],
  },
  {
    baseForm: 'にわたって',
    reading: 'にわたって',
    meaning: 'over; spanning; throughout',
    jlpt: 'N2',
    variants: ['に渡って', 'にわたる', 'に渡る', 'にわたり', 'に渡り'],
  },
  {
    baseForm: 'のもとで',
    reading: 'のもとで',
    meaning: 'under (someone’s guidance/conditions)',
    jlpt: 'N2',
    variants: ['の下で', 'のもとに', 'の下に'],
  },
  {
    baseForm: 'に限って',
    reading: 'にかぎって',
    meaning: 'of all things/times; only; specifically',
    jlpt: 'N2',
    variants: ['に限らず', 'に限り', 'にかぎって', 'にかぎらず'],
  },
  {
    baseForm: 'に反して',
    reading: 'にはんして',
    meaning: 'contrary to; against',
    jlpt: 'N2',
    variants: ['に反する', 'に反し', 'にはんして'],
  },
  {
    baseForm: 'を込めて',
    reading: 'をこめて',
    meaning: 'filled with (emotion/effort); wholeheartedly',
    jlpt: 'N2',
    variants: ['をこめて', 'を込めた', 'をこめた'],
  },

  // =========================================================================
  // 5. High-Frequency Spoken Idioms, Body-Part Idioms & Emotional Patterns
  // =========================================================================
  {
    baseForm: '気が置けない',
    reading: 'きがおけない',
    meaning: 'comfortable with; no need to stand on ceremony',
    jlpt: 'N1',
    variants: expandVerbNai([
      ['気が置け', '気が置け'],
      ['気がおけ', '気がおけ'],
    ]),
  },
  {
    baseForm: '気がする',
    reading: 'きがする',
    meaning: 'have a feeling that; feel like',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '気にする',
    reading: 'きにする',
    meaning: 'worry about; mind; care about',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '気になる',
    reading: 'きになる',
    meaning: 'be on one’s mind; be curious or worried about',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '気がつく',
    reading: 'きがつく',
    meaning: 'notice; realize; become aware of',
    jlpt: 'N3',
    matchByLastBase: true,
    baseVariants: ['気が付く'],
  },
  {
    baseForm: '気をつける',
    reading: 'きをつける',
    meaning: 'be careful; pay attention; take care',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['気を付ける'],
  },
  {
    baseForm: '気に入る',
    reading: 'きにいる',
    meaning: 'like; be pleased with; take a liking to',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '気が済む',
    reading: 'きがすむ',
    meaning: 'feel satisfied; get it out of one’s system',
    jlpt: 'N2',
    matchByLastBase: true,
    baseVariants: ['気がすむ'],
  },
  {
    baseForm: '気が長い',
    reading: 'きがながい',
    meaning: 'patient; easygoing',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '気が短い',
    reading: 'きがみじかい',
    meaning: 'short-tempered; impatient',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '手に入れる',
    reading: 'てにいれる',
    meaning: 'obtain; get hold of; acquire',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '手に入る',
    reading: 'てにはいる',
    meaning: 'come into one’s possession; be obtained',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '間に合う',
    reading: 'まにあう',
    meaning: 'be in time for; make it in time',
    jlpt: 'N4',
    matchByLastBase: true,
  },
  {
    baseForm: '役に立つ',
    reading: 'やくにたつ',
    meaning: 'be useful; be helpful',
    jlpt: 'N4',
    matchByLastBase: true,
    baseVariants: ['役にたつ'],
  },
  {
    baseForm: '頭に来る',
    reading: 'あたまにくる',
    meaning: 'get angry; be infuriating',
    jlpt: 'N3',
    matchByLastBase: true,
    baseVariants: ['頭にくる'],
  },
  {
    baseForm: '目につく',
    reading: 'めにつく',
    meaning: 'catch one’s eye; stand out; be noticeable',
    jlpt: 'N2',
    matchByLastBase: true,
    baseVariants: ['目に付く'],
  },
  {
    baseForm: '目を引く',
    reading: 'めをひく',
    meaning: 'attract attention; be eye-catching',
    jlpt: 'N2',
    matchByLastBase: true,
    baseVariants: ['目を惹く', '目をひく'],
  },
  {
    baseForm: '目を通す',
    reading: 'めをとおす',
    meaning: 'look over; glance through; skim',
    jlpt: 'N2',
    matchByLastBase: true,
  },
  {
    baseForm: '耳にする',
    reading: 'みみにする',
    meaning: 'hear (about); happen to hear',
    jlpt: 'N2',
    matchByLastBase: true,
  },
  {
    baseForm: '口にする',
    reading: 'くちにする',
    meaning: 'mention; speak of; eat or drink',
    jlpt: 'N2',
    matchByLastBase: true,
  },
  {
    baseForm: '腹が立つ',
    reading: 'はらがたつ',
    meaning: 'get angry; lose one’s temper',
    jlpt: 'N3',
    matchByLastBase: true,
  },
  {
    baseForm: '胸を張る',
    reading: 'むねをはる',
    meaning: 'be proud; puff out one’s chest',
    jlpt: 'N2',
    matchByLastBase: true,
  },
  {
    baseForm: '足を運ぶ',
    reading: 'あしをはこぶ',
    meaning: 'make the trip; go to visit',
    jlpt: 'N2',
    matchByLastBase: true,
  },
  {
    baseForm: '話にならない',
    reading: 'はなしにならない',
    meaning: 'out of the question; absurd; not worth discussing',
    jlpt: 'N2',
    variants: expandVerbNai([['話になら', '話になり']]),
  },
  {
    baseForm: '仕方がない',
    reading: 'しかたがない',
    meaning: 'cannot be helped; nothing to do about it',
    jlpt: 'N3',
    variants: expandAdjNai('仕方が', 'しかたが', '仕方'),
  },
  {
    baseForm: 'しょうがない',
    reading: 'しょうがない',
    meaning: 'cannot be helped; no use (casual)',
    jlpt: 'N3',
    variants: expandAdjNai('しょうが', '仕様が'),
  },
  {
    baseForm: 'どうしようもない',
    reading: 'どうしようもない',
    meaning: 'hopeless; nothing can be done about it',
    jlpt: 'N3',
    variants: expandAdjNai('どうしようも', 'どう仕様も'),
  },
  {
    baseForm: '無理もない',
    reading: 'むりもない',
    meaning: 'no wonder; understandable; reasonable',
    jlpt: 'N2',
    variants: expandAdjNai('無理も', 'むりも'),
  },
  {
    baseForm: 'とんでもない',
    reading: 'とんでもない',
    meaning: 'outrageous; unthinkable; not at all',
    jlpt: 'N3',
    variants: expandAdjNai('とんでも', '飛んでも'),
  },
  {
    baseForm: '当たり前',
    reading: 'あたりまえ',
    meaning: 'natural; obvious; of course',
    jlpt: 'N3',
    variants: ['あたりまえ', 'あたり前'],
  },
  {
    baseForm: '念のため',
    reading: 'ねんのため',
    meaning: 'just in case; to be on the safe side',
    jlpt: 'N3',
    variants: ['念の為', '念のために', '念の為に'],
  },
  {
    baseForm: 'てたまらない',
    reading: 'てたまらない',
    meaning: 'unbearably; extremely; dying to',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['てたまら', 'てたまり'],
      ['でたまら', 'でたまり'],
    ]),
  },
  {
    baseForm: 'てならない',
    reading: 'てならない',
    meaning: 'irresistibly; cannot help feeling',
    jlpt: 'N2',
    variants: expandVerbNai([
      ['てなら', 'てなり'],
      ['でなら', 'でなり'],
    ]),
  },
  {
    baseForm: 'てしょうがない',
    reading: 'てしょうがない',
    meaning: 'terribly; unbearably (casual)',
    jlpt: 'N2',
    variants: expandAdjNai('てしょうが', 'でしょうが'),
  },
  {
    baseForm: 'て仕方がない',
    reading: 'てしかたがない',
    meaning: 'terribly; unbearably',
    jlpt: 'N2',
    variants: expandAdjNai('て仕方が', 'で仕方が', 'てしかたが', 'でしかたが'),
  },
  {
    baseForm: 'てみせる',
    reading: 'てみせる',
    meaning: 'definitely do; prove one can do',
    jlpt: 'N2',
    matchByLastBase: true,
    baseVariants: ['て見せる', 'でみせる', 'で見せる'],
  },
];

// =========================================================================
// Fast O(1) First-Character-Indexed Lookup Tables (built once at module load)
// =========================================================================

const exactSurfaceMap = new Map<string, MweDefinition>();
const baseMatchMap = new Map<string, MweDefinition>();
const firstCharMaxLen = new Map<string, number>();

function registerSurfaceKey(key: string, def: MweDefinition, map: Map<string, MweDefinition>): void {
  if (!key) return;
  if (!map.has(key)) {
    map.set(key, def);
  }
  const ch = key[0];
  const prevMax = firstCharMaxLen.get(ch) ?? 0;
  if (key.length > prevMax) {
    firstCharMaxLen.set(ch, key.length);
  }
}

for (const def of MWE_PATTERNS) {
  registerSurfaceKey(def.baseForm, def, exactSurfaceMap);
  if (def.variants) {
    for (const v of def.variants) {
      registerSurfaceKey(v, def, exactSurfaceMap);
    }
  }
  if (def.matchByLastBase) {
    registerSurfaceKey(def.baseForm, def, baseMatchMap);
    if (def.baseVariants) {
      for (const bv of def.baseVariants) {
        registerSurfaceKey(bv, def, baseMatchMap);
      }
    }
  }
}

/**
 * Merges multi-token spans (2+ tokens, longest match first) that match curated
 * Japanese MWE & JLPT grammar patterns into single interactive MWE tokens.
 *
 * Pre-indexed by leading character for sub-millisecond execution across hundreds
 * of subtitle cues.
 */
export function mergeMweTokens(
  tokens: Token[],
  vocabMap: Record<string, VocabEntry> = {},
  readingIndex?: ReadingIndex
): Token[] {
  if (tokens.length === 0) return tokens;

  const resolvedReadingIndex = readingIndex ?? buildReadingIndex(vocabMap);
  const out: Token[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const startTok = tokens[i];
    if (!startTok.isWord || startTok.surface.length === 0) {
      out.push(startTok);
      continue;
    }

    const maxChars = firstCharMaxLen.get(startTok.surface[0]);
    if (!maxChars) {
      out.push(startTok);
      continue;
    }

    let bestEnd = -1;
    let bestDef: MweDefinition | undefined;
    let prevSurface = startTok.surface;

    for (let j = i + 1; j < tokens.length; j++) {
      const nextTok = tokens[j];
      if (!nextTok.isWord || nextTok.surface.length === 0) break;
      if (prevSurface.length >= maxChars) break;

      const accSurface = prevSurface + nextTok.surface;
      let hit = exactSurfaceMap.get(accSurface);
      if (!hit) {
        hit =
          nextTok.baseForm !== nextTok.surface
            ? baseMatchMap.get(prevSurface + nextTok.baseForm)
            : baseMatchMap.get(accSurface);
      }

      if (hit) {
        bestEnd = j;
        bestDef = hit;
      }

      prevSurface = accSurface;
      if (accSurface.length >= maxChars) break;
    }

    if (bestDef && bestEnd > i) {
      const span = tokens.slice(i, bestEnd + 1);
      const combinedSurface = span.map((t) => t.surface).join('');
      const hasKanji = containsKanji(combinedSurface);

      // Build combined hiragana reading from span parts, falling back to canonical MWE reading
      // if any kanji-containing component lacked a reading.
      const rawReading = span.map((t) => t.reading || t.surface).join('');
      const combinedReading = !containsKanji(rawReading) ? rawReading : bestDef.reading;

      const lookupCandidates =
        combinedSurface === bestDef.baseForm
          ? [bestDef.baseForm]
          : [bestDef.baseForm, combinedSurface];
      const vocabMatch = findVocabEntry(
        lookupCandidates,
        bestDef.reading,
        vocabMap,
        resolvedReadingIndex
      );
      const vocabHit = vocabMatch?.entry;
      const status: WordStatus = vocabHit ? vocabHit.status : 'unknown';

      const mergedToken: Token = {
        surface: combinedSurface,
        baseForm: bestDef.baseForm,
        reading: combinedReading,
        isWord: true,
        hasKanji,
        status,
        isMwe: true,
        mweMeaning: bestDef.meaning,
        mweJlpt: bestDef.jlpt,
      };
      if (vocabHit?.isLeech) mergedToken.isLeech = true;
      if (vocabHit?.ankiInterval !== undefined) mergedToken.ankiInterval = vocabHit.ankiInterval;

      out.push(mergedToken);
      i = bestEnd;
      continue;
    }

    // If an earlier pass (e.g. vocab/verified compound merge) already collapsed the MWE
    // into a single token, still attach MWE metadata consistently.
    const singleHit =
      exactSurfaceMap.get(startTok.surface) ??
      (startTok.baseForm !== startTok.surface ? baseMatchMap.get(startTok.baseForm) : undefined);
    if (singleHit) {
      const annotated: Token = {
        ...startTok,
        baseForm: singleHit.baseForm,
        reading: startTok.reading || singleHit.reading,
        isMwe: true,
        mweMeaning: singleHit.meaning,
        mweJlpt: singleHit.jlpt,
      };
      out.push(annotated);
      continue;
    }

    out.push(startTok);
  }

  return out;
}

/**
 * Classifies a tokenized subtitle cue by comprehensible-input difficulty:
 * - `'empty'`: no non-ignored content words
 * - `'i+0'`: 0 unknown words
 * - `'1T'`: exactly 1 unique unknown word (deduplicated by `baseForm`)
 * - `'i+N'`: 2+ unique unknown words
 */
export function analyzeCueDifficulty(tokens: Token[]): CueDifficulty {
  const unknownTokens: Token[] = [];
  const learningTokens: Token[] = [];
  const leechTokens: Token[] = [];

  const seenUnknown = new Set<string>();
  const seenLearning = new Set<string>();
  const seenLeech = new Set<string>();

  let totalWords = 0;
  let knownWords = 0;

  for (const t of tokens) {
    if (!t.isWord || t.status === 'ignored') continue;
    totalWords++;

    if (t.status === 'known') {
      knownWords++;
    } else if (t.status === 'learning') {
      if (!seenLearning.has(t.baseForm)) {
        seenLearning.add(t.baseForm);
        learningTokens.push(t);
      }
    } else if (t.status === 'unknown') {
      if (!seenUnknown.has(t.baseForm)) {
        seenUnknown.add(t.baseForm);
        unknownTokens.push(t);
      }
    }

    if (t.isLeech && !seenLeech.has(t.baseForm)) {
      seenLeech.add(t.baseForm);
      leechTokens.push(t);
    }
  }

  if (totalWords === 0) {
    return {
      kind: 'empty',
      unknownTokens,
      learningTokens,
      leechTokens,
      knownRatio: 0,
      totalWords: 0,
      knownWords: 0,
    };
  }

  const knownRatio = knownWords / totalWords;

  if (unknownTokens.length === 0) {
    return {
      kind: 'i+0',
      unknownTokens,
      learningTokens,
      leechTokens,
      knownRatio,
      totalWords,
      knownWords,
    };
  }

  if (unknownTokens.length === 1) {
    return {
      kind: '1T',
      unknownTokens,
      learningTokens,
      leechTokens,
      oneTargetToken: unknownTokens[0],
      knownRatio,
      totalWords,
      knownWords,
    };
  }

  return {
    kind: 'i+N',
    unknownTokens,
    learningTokens,
    leechTokens,
    knownRatio,
    totalWords,
    knownWords,
  };
}
