import {
  getModelCapabilityRecord, type ModelCapabilityRecord, type ModelSelection, type OperatorModelCapability,
} from '../../api/capabilities.js';
import type { JobReadinessArea, JobReadinessReport, ReadinessDiagnostics } from './protocol.js';

export function evaluateTools(
  selection: ModelSelection,
  operatorCapabilities: readonly OperatorModelCapability[],
  strict: boolean,
  area: JobReadinessArea,
  { addBlocker, addWarning }: ReadinessDiagnostics,
): JobReadinessReport['capability'] {
  let capability: JobReadinessReport['capability'] = {
    source: 'unknown',
    verified: false,
    supportsToolUse: null,
  };

  const operatorCapability = operatorCapabilities.find(
    (entry) => entry.provider === selection.provider && entry.model === selection.model,
  );
  const record: ModelCapabilityRecord | undefined = getModelCapabilityRecord(
    selection.provider,
    selection.model,
    operatorCapability,
  );

  if (!record) {
    const detail =
      `Tool support for "${selection.provider}/${selection.model}" is not declared in the ` +
      'shipped model registry.';
    if (strict) {
      addBlocker(
        'model_capabilities_unknown',
        'needs_input',
        detail,
        'Choose a registry model or add an explicit job.operatorCapabilities declaration for this model.',
      );
      area.ok = false;
    } else {
      addWarning('model_capabilities_unknown', `${detail} A strict job will not start until declared.`);
    }
  } else {
    capability = {
      source: record.source,
      verified: record.verified,
      supportsToolUse: record.supportsToolUse,
    };
    area.detail =
      `${record.source}${record.verified ? '' : ' (unverified)'} · ` +
      `tool use ${record.supportsToolUse ? 'supported' : 'unsupported'}`;
    if (record.source === 'operator') {
      addWarning(
        'operator_capability_unverified',
        'Operator-supplied capability data is declared but never verified; live-task support cannot be claimed from it.',
      );
    }
    if (!record.supportsToolUse) {
      addBlocker(
        'tool_use_unsupported',
        'provider_error',
        `Model "${selection.provider}/${selection.model}" is known not to support tool use.`,
        'Choose a tool-capable model (for Ollama, e.g. llama3.1 or newer) before starting a job.',
      );
      area.ok = false;
    }
  }
  return capability;
}
