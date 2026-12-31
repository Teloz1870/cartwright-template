/**
 * design.md serializer — the opposite of the parser. Takes a DesignMdSpec and
 * emits a canonical design.md string that round-trips cleanly through
 * parseDesignMd().
 *
 * Used by `npx cartwright design export <slug>` so designs can be shared
 * between shops or committed to a private design library without having
 * to hand-write YAML. The caller typically resolves DesignPack →
 * DesignMdSpec via designs/<slug>/design.md (the canonical source) — that
 * file IS already the canonical form, we just normalise it.
 */
import yaml from "js-yaml";
import type { DesignMdSpec } from "./spec";

export function serializeDesignMd(spec: DesignMdSpec, body = ""): string {
  // js-yaml's dump produces block-style YAML that matches hand-written
  // design.md files (no flow-style brackets). lineWidth=120 so long
  // copy strings do not fold unnecessarily; noRefs so a repeated string does not get
  // anchor refs that are hard for humans to read.
  const frontmatter = yaml.dump(spec, {
    lineWidth: 120,
    noRefs: true,
    sortKeys: false,    // keep the field order from DesignMdSpec
  });

  // Trim the trailing newline from the dump (we add our own consistent
  // separator). Append the body with a single newline in between.
  const trimmedBody = body.trim();
  return `---\n${frontmatter.trimEnd()}\n---\n${trimmedBody ? `\n${trimmedBody}\n` : ""}`;
}
