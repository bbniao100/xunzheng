import type { Assessment } from "../frontend/workbench/data";

export function reportSources(
  run: Pick<Assessment, "evidence" | "tool_calls">,
): {
  groups: { name: string; cats: Set<string>; where: string }[];
  pilot: string[];
};
