/** Types for the gate script, so the spec that imports `evaluate` typechecks. */
export function evaluate(
  envs: { key: string; value: string | null; is_preview: boolean }[],
  required: string[],
): { problems: string[]; valuesReadable: boolean; present: string[] };
