/**
 * 后端防线：以 Zod 作为唯一数据契约源（运行时校验 + 前后端共享类型推导）。
 */
import type { z } from "zod";

export class ContractValidationError extends Error {
  public readonly issues: z.ZodIssue[];
  public readonly boundary: string;

  constructor(boundary: string, error: z.ZodError) {
    const detail = error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    super(`[ContractValidationError:${boundary}] 数据契约校验失败：${detail}`);
    this.name = "ContractValidationError";
    this.boundary = boundary;
    this.issues = error.issues;
  }
}

export function parseBoundary<TSchema extends z.ZodTypeAny>(
  schema: TSchema,
  input: unknown,
  boundary = "api"
): z.infer<TSchema> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ContractValidationError(boundary, result.error);
  }
  return result.data;
}

export interface ApiContract<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny> {
  readonly name: string;
  readonly input: TInput;
  readonly output: TOutput;
  parseInput: (raw: unknown) => z.infer<TInput>;
  parseOutput: (raw: unknown) => z.infer<TOutput>;
}

export function defineContract<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  name: string,
  schemas: { input: TInput; output: TOutput }
): ApiContract<TInput, TOutput> {
  return {
    name,
    input: schemas.input,
    output: schemas.output,
    parseInput: (raw: unknown) => parseBoundary(schemas.input, raw, `${name}.input`),
    parseOutput: (raw: unknown) => parseBoundary(schemas.output, raw, `${name}.output`),
  };
}
