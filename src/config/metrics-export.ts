import {
  parseBooleanAllowlist,
  YES_NO_BOOL_FALSY,
  YES_NO_BOOL_TRUTHY,
} from './boolean.js';
import { initializeProjectConfig } from './project-config.js';

initializeProjectConfig();

export function isMetricsExportEnabled(
  raw: string | undefined = process.env.KB_METRICS_EXPORT,
): boolean {
  return parseBooleanAllowlist(raw, {
    truthy: YES_NO_BOOL_TRUTHY,
    falsy: YES_NO_BOOL_FALSY,
    defaultValue: false,
  });
}

export const OPENMETRICS_CONTENT_TYPE =
  'application/openmetrics-text; version=1.0.0; charset=utf-8';
