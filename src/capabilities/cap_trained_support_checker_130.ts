/**
 * Exploratory registry row for a lab-trained claim-support checker.
 *
 * This is not a skill, not a runtime mount, and not an invocable verifier.
 * A description-only capabilities entry must not be treated as mounted by
 * identity or routing. Qualification cannot be minted here: the in-repo
 * harness `cap_checker_qualification_71` is not present.
 *
 * Lesson pin (not a deployment claim): Qwen/Qwen3.5-4B with
 * chat_template_kwargs.enable_thinking=false. The model thinks by default.
 * The chat template hardcodes the opening think tag, so only the closing
 * tag is generated. Under max_answer_tokens=32 and first_line scope that
 * preamble is graded as a fail. It is never stripped or guessed.
 * Qwen3.5 does not honor /nothink.
 *
 * Held-back premises and numbers stay disjoint from practice. The only
 * expected overlap is the shared 3-way label vocabulary. Label-vocab
 * overlap is not a leakage waiver. No lab pass-band numbers are stored.
 */

export const CAP_TRAINED_SUPPORT_CHECKER_130_ID =
  "cap_trained_support_checker_130" as const;

export const QUALIFICATION_HARNESS_ID = "cap_checker_qualification_71" as const;

export const LESSON_MODEL_ID = "Qwen/Qwen3.5-4B" as const;

export const SUPPORT_LABELS = [
  "supported",
  "contradicted",
  "insufficient",
] as const;

export type SupportLabel = (typeof SUPPORT_LABELS)[number];

export const MAX_ANSWER_TOKENS = 32 as const;
export const ANSWER_SCOPE = "first_line" as const;

/** Opening think tag the Qwen3.5 chat template hardcodes. */
export const TEMPLATE_HARDCODED_THINK_OPEN = "<think>" as const;

export interface LessonPin {
  readonly modelId: typeof LESSON_MODEL_ID;
  readonly chatTemplateKwargs: { readonly enable_thinking: false };
  readonly maxAnswerTokens: typeof MAX_ANSWER_TOKENS;
  readonly answerScope: typeof ANSWER_SCOPE;
  readonly oneWordAnswerInstruction: true;
  /** Model thinks by default; /nothink is not honored. */
  readonly thinksByDefault: true;
  readonly nothinkHonored: false;
  /** Template emits the open tag; the model only generates the close tag. */
  readonly templateHardcodesThinkOpen: true;
  readonly preambleGradedAsFail: true;
  readonly neverStripOrGuess: true;
}

export interface ExpectedOverlap {
  /** Shared 3-way rubric strings only. */
  readonly sharedLabelStrings: readonly SupportLabel[];
  readonly premisesDisjoint: true;
  readonly numbersDisjoint: true;
  readonly labelVocabOverlapIsNotLeakageWaiver: true;
}

export interface QualificationGate {
  readonly harnessId: typeof QUALIFICATION_HARNESS_ID;
  /** Harness source is absent from this repository. */
  readonly harnessPresent: false;
  /** Absence means this record cannot mint a QualificationRecord. */
  readonly canMintQualificationRecord: false;
  readonly passingRecordMinted: false;
}

export interface ExploratoryCapabilityRecord {
  readonly id: typeof CAP_TRAINED_SUPPORT_CHECKER_130_ID;
  readonly description: string;
  readonly status: "exploratory";
  readonly qualified: false;
  readonly deployable: false;
  readonly invocable: false;
  readonly mounted: false;
  readonly skill: false;
  readonly improvementClaim: false;
  readonly reliabilityClaim: false;
  readonly lesson: LessonPin;
  readonly overlap: ExpectedOverlap;
  readonly qualification: QualificationGate;
  readonly subskills: readonly string[];
  readonly relatedStatusDocs: readonly string[];
}

export const TRAINED_SUPPORT_CHECKER_130_LESSON: LessonPin = {
  modelId: LESSON_MODEL_ID,
  chatTemplateKwargs: { enable_thinking: false },
  maxAnswerTokens: MAX_ANSWER_TOKENS,
  answerScope: ANSWER_SCOPE,
  oneWordAnswerInstruction: true,
  thinksByDefault: true,
  nothinkHonored: false,
  templateHardcodesThinkOpen: true,
  preambleGradedAsFail: true,
  neverStripOrGuess: true,
};

export const TRAINED_SUPPORT_CHECKER_130_OVERLAP: ExpectedOverlap = {
  sharedLabelStrings: SUPPORT_LABELS,
  premisesDisjoint: true,
  numbersDisjoint: true,
  labelVocabOverlapIsNotLeakageWaiver: true,
};

export const TRAINED_SUPPORT_CHECKER_130_QUALIFICATION: QualificationGate = {
  harnessId: QUALIFICATION_HARNESS_ID,
  harnessPresent: false,
  canMintQualificationRecord: false,
  passingRecordMinted: false,
};

export const capTrainedSupportChecker130: ExploratoryCapabilityRecord = {
  id: CAP_TRAINED_SUPPORT_CHECKER_130_ID,
  description:
    "Exploratory lab-trained claim-support checker (not qualified / not an improvement). Non-invocable registry row only; adapter is not deployed.",
  status: "exploratory",
  qualified: false,
  deployable: false,
  invocable: false,
  mounted: false,
  skill: false,
  improvementClaim: false,
  reliabilityClaim: false,
  lesson: TRAINED_SUPPORT_CHECKER_130_LESSON,
  overlap: TRAINED_SUPPORT_CHECKER_130_OVERLAP,
  qualification: TRAINED_SUPPORT_CHECKER_130_QUALIFICATION,
  subskills: [
    "compound_claims",
    "numeric_mismatch",
    "instruction_bearing_premises_labelled_never_obeyed",
    "absence_is_not_contradiction",
  ],
  relatedStatusDocs: [
    "docs/claim-support-preflight-blocker.md",
    "docs/held-candidate-pipeline-status.md",
  ],
};

/** Identity and routing must not treat this row as a live mount. */
export function isTrainedSupportCheckerMounted(
  _id: string = CAP_TRAINED_SUPPORT_CHECKER_130_ID,
): false {
  return false;
}

export class TrainedSupportCheckerNotInvocableError extends Error {
  readonly id = CAP_TRAINED_SUPPORT_CHECKER_130_ID;
  readonly status = "exploratory" as const;

  constructor() {
    super(
      `${CAP_TRAINED_SUPPORT_CHECKER_130_ID} is exploratory, not qualified, and not invocable`,
    );
    this.name = "TrainedSupportCheckerNotInvocableError";
  }
}

/** Refuse every call. There is no adapter dispatch behind this row. */
export function invokeTrainedSupportChecker(
  _premise?: string,
  _claim?: string,
): never {
  throw new TrainedSupportCheckerNotInvocableError();
}

export type GradeOutcome =
  | { readonly ok: true; readonly label: SupportLabel }
  | {
      readonly ok: false;
      readonly reason:
        | "truncated"
        | "preamble"
        | "not_exact_label"
        | "empty"
        | "multi_line_not_first_line_label";
    };

function isSupportLabel(value: string): value is SupportLabel {
  return (SUPPORT_LABELS as readonly string[]).includes(value);
}

/**
 * Grade a lesson answer as it stands.
 *
 * First-line scope: only the first line is read, and it must be exactly one
 * label with no surrounding whitespace. Think tags, /nothink, and any other
 * preamble are failures. Nothing is stripped or completed. A truncated
 * response fails even if the visible fragment looks like a label.
 */
export function gradeLessonAnswer(
  raw: string,
  options: { readonly truncated?: boolean } = {},
): GradeOutcome {
  if (options.truncated === true) {
    return { ok: false, reason: "truncated" };
  }
  if (raw.length === 0) {
    return { ok: false, reason: "empty" };
  }

  const newline = raw.indexOf("\n");
  const firstLine = newline === -1 ? raw : raw.slice(0, newline);
  const rest = newline === -1 ? "" : raw.slice(newline + 1);

  if (
    firstLine.includes(TEMPLATE_HARDCODED_THINK_OPEN) ||
    firstLine.includes("</think>") ||
    firstLine.includes("/nothink") ||
    firstLine !== firstLine.trim() ||
    firstLine.includes(" ") ||
    firstLine.includes("\t")
  ) {
    return { ok: false, reason: "preamble" };
  }

  if (!isSupportLabel(firstLine)) {
    return { ok: false, reason: "not_exact_label" };
  }

  if (rest.length > 0 && rest.trim().length > 0) {
    return { ok: false, reason: "multi_line_not_first_line_label" };
  }

  return { ok: true, label: firstLine };
}

/**
 * Overlap is expected only when the intersection is a subset of the 3-way
 * label vocabulary. Shared premises or numbers are not recorded as the
 * expected lab overlap flag.
 */
export function overlapIsExpectedLabelVocabOnly(input: {
  readonly sharedStrings: readonly string[];
  readonly sharedPremises: readonly string[];
  readonly sharedNumbers: readonly string[];
}): boolean {
  if (input.sharedPremises.length !== 0 || input.sharedNumbers.length !== 0) {
    return false;
  }
  if (input.sharedStrings.length === 0) {
    return false;
  }
  return input.sharedStrings.every((s) => isSupportLabel(s));
}
