import Ajv from 'ajv';
import Ajv2019 from 'ajv/dist/2019';
import Ajv2020 from 'ajv/dist/2020';
import type { ValidateFunction } from 'ajv';
import { RuntimeError } from '../runtime/store';

const options = { strict: false, validateFormats: false, addUsedSchema: false } as const;

export function inspectMcpSchema(schema: Record<string, unknown> | boolean) {
  if (Buffer.byteLength(JSON.stringify(schema)) > 16_000)
    throw new RuntimeError('INVALID_ARGUMENT', 'The MCP schema exceeds its size limit.');
  let nodes = 0;
  const visit = (value: unknown, depth: number) => {
    if (++nodes > 650 || depth > 16) throw new Error('schema complexity');
    if (Array.isArray(value)) value.forEach((item) => visit(item, depth + 1));
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (['$ref', '$dynamicRef', '$recursiveRef'].includes(key) && (typeof item !== 'string' || !item.startsWith('#')))
        throw new Error('external schema reference');
      if (key === 'pattern' && typeof item === 'string') boundedPattern(item);
      if (key === 'patternProperties' && item && typeof item === 'object')
        Object.keys(item).forEach(boundedPattern);
      visit(item, depth + 1);
    }
  };
  try {
    visit(schema, 0);
    const dialect = typeof schema === 'object' && typeof schema.$schema === 'string' ? schema.$schema.replace(/#$/, '') : undefined;
    if (!dialect || dialect === 'https://json-schema.org/draft/2020-12/schema') return '2020-12';
    if (dialect === 'https://json-schema.org/draft/2019-09/schema') return '2019-09';
    if (dialect === 'http://json-schema.org/draft-07/schema') return 'draft-07';
    throw new Error('unsupported dialect');
  } catch {
    throw new RuntimeError('INVALID_ARGUMENT', 'The MCP schema is unsupported or exceeds validation limits.');
  }
}

export function compileMcpSchema(schema: Record<string, unknown> | boolean): ValidateFunction {
  const dialect = inspectMcpSchema(schema);
  const validator = dialect === '2020-12' ? new Ajv2020(options)
    : dialect === '2019-09' ? new Ajv2019(options) : new Ajv(options);
  try { return validator.compile(schema); }
  catch { throw new RuntimeError('INVALID_ARGUMENT', 'The MCP definition does not contain a valid JSON Schema.'); }
}

function boundedPattern(pattern: string) {
  if (pattern.length > 160 || /[()|]|\\[1-9]/.test(pattern) || (pattern.match(/[*+{]/g)?.length ?? 0) > 2)
    throw new Error('unbounded schema pattern');
}

export function matchesSchema(validate: ValidateFunction, value: unknown) {
  try { return validate(value) === true; } catch { return false; }
}
