import type { CategoryItem } from "@/lib/category/category-types";

/**
 * The subcategory an entry of a category page opens on the shelf, or null.
 *
 * picnic-web gives each entry the web page it opens (since 89badd9):
 * `/categories/<category>/<subcategory>` for a subcategory or the offers of
 * the category (`promotions-<category>`), and `/categories/<other category>`
 * where a store ("Supermarkt") lists whole categories. Only the first kind is
 * a tab of this category; the desk's pages use the same paths, so the others
 * are plain links.
 */
export function subcategoryOf(item: CategoryItem, categoryId: string): string | null {
  const [empty, root, parent, sub, ...rest] = item.href.split("/");
  if (empty !== "" || root !== "categories" || !parent || !sub || rest.length) return null;
  try {
    return decodeURIComponent(parent) === categoryId ? decodeURIComponent(sub) : null;
  } catch {
    return null;
  }
}
