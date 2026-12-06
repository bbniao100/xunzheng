import type { Assessment, Sample } from "../frontend/workbench/data";
export function renderReport(
  run: Assessment,
  sample: Sample,
  status: string,
  logo?: string,
): HTMLElement;
