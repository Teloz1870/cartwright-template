/**
 * The footer's GitHub link is optional. `brand.footer.githubUrl` defaults to the
 * engine's template repository, and `create-cartwright` empties it in every
 * scaffold (first-impression contract: the block stays hidden until the owner
 * sets one). Both shared footers rendered the link unconditionally, so a fresh
 * customer store shipped `<a href="">GitHub Profile</a>` — a link to the page
 * itself. This returns the href to render, or `null` when there is nothing to
 * link to (empty, whitespace-only or not a string).
 */
export function footerGithubHref(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const href = value.trim();
  return href === "" ? null : href;
}
