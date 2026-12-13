import { z } from 'zod';
import { readContextSelectionSchema, readOrdinalDomainOptionsSchema } from './read-context';
import type {
  NativeReadContext,
  ReadContextSelection,
  ReadOrdinalDomainOptions,
} from './read-context';
import type { PiNativeLiveToolOccurrence, PiNativeOperationRef } from './piDialoguePorts';

export const READ_CONTEXT_QUESTION_PREFIX = 'read-context:';
/** Model proposals are operands. Only the committed author choice establishes the bound. */
export const readContextChoiceSchema = z
  .object({
    episodeId: z.string().trim().min(1).max(256),
    selection: readContextSelectionSchema,
  })
  .strict();
export type ReadContextChoice = z.infer<typeof readContextChoiceSchema>;
// SQLite locators are converted to Number by readers. Prove the decimal value
// is positive and exactly representable first, without a lossy conversion.
const sqliteLocatorSchema = z
  .string()
  .regex(/^\d+$/)
  .refine(
    (value) => {
      const digits = value.replace(/^0+/, '');
      const maximum = '9007199254740991';
      return (
        digits.length > 0 &&
        (digits.length < maximum.length || (digits.length === maximum.length && digits <= maximum))
      );
    },
    { message: 'Expected a positive safely representable SQLite locator' },
  );
export const readContextQuestionRefSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    conversationId: sqliteLocatorSchema,
    entryId: sqliteLocatorSchema,
    questionId: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ReadContextQuestionRef = z.infer<typeof readContextQuestionRefSchema>;
export interface NativeReadContextQuestion {
  ref: ReadContextQuestionRef;
  question: string;
  candidates: Array<{ headline: string; detail: string }>;
  choices: ReadContextChoice[];
  ordinalDomains?: ReadOrdinalDomainOptions;
}
export const nativeReadContextQuestionSchema: z.ZodType<NativeReadContextQuestion> = z
  .object({
    ref: readContextQuestionRefSchema,
    question: z.string().min(1),
    candidates: z
      .array(z.object({ headline: z.string().min(1), detail: z.string() }))
      .min(1)
      .max(5),
    choices: z.array(readContextChoiceSchema).min(1).max(5),
    ordinalDomains: readOrdinalDomainOptionsSchema.optional(),
  })
  .strict();
export interface NativeReadContextQuestionInput {
  operation: PiNativeOperationRef;
  toolOccurrence: PiNativeLiveToolOccurrence;
  /** Exact original tool arguments, before runtime-normalized scope fields. */
  params: unknown;
  questionId: string;
  choices: ReadContextChoice[];
}
export interface NativeReadContextQuestionAnswer {
  projectPath: string;
  sessionId: string;
  ref: ReadContextQuestionRef;
  answer: { kind: 'candidate'; index: number; text: string };
}
export interface NativeReadContextBinding {
  originalBindingHash: string;
  inputEntryId: string;
  inputSha256: string;
  sourceWitnessSha256: string;
  question: ReadContextQuestionRef;
  answerEntryId: string;
}
export interface QualifiedReadContextSelection {
  choice: { episodeId: string; selection: ReadContextSelection };
  context: NativeReadContext;
}
