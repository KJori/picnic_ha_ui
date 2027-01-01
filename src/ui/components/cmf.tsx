/**
 * Pages of Picnic's content engine (CMF), such as most theme pages, on the
 * shelf. picnic-api reads them into sections of blocks (CmfPage); picnic-web
 * returns them from /api/pages/products as `cmfPage`. The desk shows each
 * section's products as a grid, its recipes as recipe cards, and its cards,
 * links and offers as labels that open the page they point to, routed by
 * picnic-web's own deep-link resolver.
 */
import { Fragment, useMemo, useState } from "react";

import type { CmfBlock, CmfItem, CmfPage, CmfSection, CmfSectionTitle } from "@/lib/cmf/cmf-page-types";
import { resolveDeepLinkRoute } from "@/lib/core/deep-link-route";
import type { RecipeItem } from "@/lib/core/types";
import { mapProductTile } from "@/lib/product/map-product-tile";
import { mapRecipe } from "@/lib/recipe/map-recipe";

import { href } from "../lib/router";
import { RecipeCard } from "../pages/recipes";
import { useT } from "../state/session";
import { Hint, Img } from "./common";
import { ProductGrid } from "./products";

type Product = NonNullable<ReturnType<typeof mapProductTile>>;

/** A link the desk can open: a deep link routed to a desk path, or null. */
function routeOf(deeplink: string | null | undefined, title: string): string | null {
  return deeplink ? resolveDeepLinkRoute(deeplink, title) : null;
}

/** A label that opens a page, with an optional picture and a second line. */
type Jump = { key: string; title: string; detail: string | null; imageId: string | null; route: string | null };

/** The items of a carousel or list, split into products, recipes and labels, in order within each. */
function splitItems(items: CmfItem[], tokens: Record<string, string>, seeAll: string) {
  const products: Product[] = [];
  const recipes: RecipeItem[] = [];
  const jumps: Jump[] = [];
  for (const [index, item] of items.entries()) {
    switch (item.type) {
      case "product": {
        const product = mapProductTile(item.product, tokens);
        if (product) products.push(product);
        break;
      }
      case "recipe":
        recipes.push(mapRecipe(item.recipe));
        break;
      case "card": {
        const title = (item.card.title ?? "").replace(/\s+/g, " ").trim();
        // A card whose text is in its picture has no title; it is shown only when it opens something.
        const route = routeOf(item.card.deeplink, title);
        if (title || route) {
          jumps.push({ key: `card-${index}`, title: title || seeAll, detail: item.card.subtitle, imageId: item.card.imageId, route });
        }
        break;
      }
      case "link": {
        const title = [item.link.title, item.link.laurel].filter(Boolean).join(" ");
        jumps.push({ key: `link-${index}`, title, detail: item.link.label?.text ?? null, imageId: item.link.imageId, route: routeOf(item.link.deeplink, title) });
        break;
      }
      case "promotionGroup": {
        const { group } = item;
        jumps.push({
          key: `group-${index}`,
          title: group.name,
          detail: [group.label, group.example].filter(Boolean).join(" · ") || null,
          imageId: null,
          route: `/promotions/${encodeURIComponent(group.id)}`,
        });
        break;
      }
      case "more": {
        const title = item.more.text ?? seeAll;
        const full = item.more.totalCount ? `${title} (${item.more.totalCount})` : title;
        jumps.push({ key: `more-${index}`, title: full, detail: null, imageId: null, route: routeOf(item.more.deeplink, title) });
        break;
      }
    }
  }
  return { products, recipes, jumps };
}

function Jumps({ jumps }: { jumps: Jump[] }) {
  if (!jumps.length) return null;
  return (
    <div className="chips cmf-jumps">
      {jumps.map((jump) => {
        const body = (
          <>
            {jump.imageId && <Img id={jump.imageId} name={jump.title} />}
            <span>
              <b>{jump.title}</b>
              {jump.detail && <span className="hint-inline">{jump.detail}</span>}
            </span>
          </>
        );
        return jump.route ? (
          <a key={jump.key} className="chip cmf-jump" href={href(jump.route)}>
            {body}
          </a>
        ) : (
          <span key={jump.key} className="chip cmf-jump">
            {body}
          </span>
        );
      })}
    </div>
  );
}

function Items({ items, tokens }: { items: CmfItem[]; tokens: Record<string, string> }) {
  const { t } = useT();
  const { products, recipes, jumps } = useMemo(() => splitItems(items, tokens, t.seeAll), [items, tokens, t.seeAll]);
  return (
    <>
      {products.length > 0 && <ProductGrid products={products} />}
      {recipes.length > 0 && (
        <ul className="recipes">
          {recipes.map((recipe) => (
            <RecipeCard key={recipe.id} recipe={recipe} />
          ))}
        </ul>
      )}
      <Jumps jumps={jumps} />
    </>
  );
}

function Title({ title }: { title: CmfSectionTitle }) {
  const text = [title.text, title.laurel].filter(Boolean).join(" ");
  const route = routeOf(title.deeplink, text);
  const label = title.label && <span className="offer">{title.label.text}</span>;
  return <h3>{route ? <a href={href(route)}>{label}{text}</a> : <>{label}{text}</>}</h3>;
}

/**
 * A row with filter pills ("Voor jou", "Nieuw" on the cookbook home), which
 * picnic-api reads as a "tabs" block: the pills, and the block of the chosen
 * one, the first at the start.
 */
function Pills({ block, tokens }: { block: Extract<CmfBlock, { type: "tabs" }>; tokens: Record<string, string> }) {
  const [picked, setPicked] = useState<string | null>(null);
  const tabs = block.tabs.filter((tab) => shows(tab.block));
  const open = tabs.find((tab) => tab.id === picked) ?? tabs[0];
  if (!open) return null;
  return (
    <>
      {tabs.length > 1 && (
        <div className="chips cmf-pills">
          {tabs.map((tab) => (
            <button key={tab.id} type="button" className="chip" aria-pressed={tab.id === open.id} onClick={() => setPicked(tab.id)}>
              {tab.title}
            </button>
          ))}
        </div>
      )}
      <Block key={open.id} block={open.block} tokens={tokens} />
    </>
  );
}

function Block({ block, tokens }: { block: CmfBlock; tokens: Record<string, string> }) {
  const { t } = useT();
  switch (block.type) {
    case "tabs":
      return <Pills block={block} tokens={tokens} />;
    case "carousel":
    case "list":
      return <Items items={block.items} tokens={tokens} />;
    case "text":
      return <p className="cmf-text">{block.bold ? <b>{block.text}</b> : block.text}</p>;
    case "divider":
      return <hr className="cmf-divider" />;
    case "personalPromotions": {
      const route = routeOf(block.deeplink, block.title);
      return (
        <div className="cmf-box">
          <h3>{route ? <a href={href(route)}>{block.title}</a> : block.title}</h3>
          {block.remaining !== null && block.remaining > 0 && (
            <p className="hint">{t.personalPromotionsRemaining.replace("{count}", String(block.remaining))}</p>
          )}
          <Items items={block.items} tokens={tokens} />
        </div>
      );
    }
    case "loyaltyTracker":
      return (
        <p className="cmf-text">
          {block.headline.prefix} <b>{block.headline.highlight}</b>
          {block.points !== null && (
            <>
              {" · "}
              {block.pointsLabel.prefix} <b>{block.points}</b> {block.pointsLabel.suffix}
            </>
          )}
          {block.footer && <span className="hint-inline"> · {block.footer.message}</span>}
        </p>
      );
    default:
      return null;
  }
}

/** Does the block show anything? */
function shows(block: CmfBlock): boolean {
  if (block.type === "carousel" || block.type === "list" || block.type === "personalPromotions") return block.items.length > 0;
  if (block.type === "text") return block.text.trim() !== "";
  if (block.type === "tabs") return block.tabs.some((tab) => shows(tab.block));
  return true;
}

/** The sections of a CMF page, in Picnic's order. */
function Sections({ sections, tokens }: { sections: CmfSection[]; tokens: Record<string, string> }) {
  return (
    <>
      {sections.map((section, index) => (
        <section key={`${section.id}-${index}`} className="group cmf-section">
          {section.title && <Title title={section.title} />}
          {section.blocks.filter(shows).map((block, blockIndex) => (
            <Fragment key={`${block.type}-${blockIndex}`}>
              <Block block={block} tokens={tokens} />
            </Fragment>
          ))}
        </section>
      ))}
    </>
  );
}

/**
 * A CMF page on the shelf: its sections in Picnic's order. A page with tabs
 * (the home page has "Supermarkt" and "Versmarkt") shows the sections outside
 * the tabs, the tabs, and the sections of the open tab, the first at the start.
 */
export function CmfPageView({ page }: { page: CmfPage }) {
  const { t } = useT();
  const [chosenTab, setChosenTab] = useState<string | null>(null);
  const sections = (Array.isArray(page.sections) ? page.sections : []).filter(
    (section) => section.title || section.blocks.some(shows)
  );
  const tabs = (Array.isArray(page.tabs) ? page.tabs : []).filter((tab) => sections.some((section) => section.tabId === tab.id));
  if (!sections.length) return <Hint>{t.noProductsInCategory}</Hint>;
  const tokens = page.tokens ?? {};
  const openTab = tabs.find((tab) => tab.id === chosenTab) ?? tabs[0];
  // A section of a tab the page doesn't list shows outside the tabs rather than not at all.
  const tabOf = (section: CmfSection) => (tabs.some((tab) => tab.id === section.tabId) ? section.tabId : null);
  const inTab = (tabId: string | null) => sections.filter((section) => tabOf(section) === tabId);
  return (
    <>
      <Sections sections={inTab(null)} tokens={tokens} />
      {openTab && (
        <>
          <div className="chips cmf-tabs" role="tablist">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="chip"
                role="tab"
                aria-selected={tab.id === openTab.id}
                aria-pressed={tab.id === openTab.id}
                onClick={() => setChosenTab(tab.id)}
              >
                {tab.title}
              </button>
            ))}
          </div>
          <Sections key={openTab.id} sections={inTab(openTab.id)} tokens={tokens} />
        </>
      )}
    </>
  );
}
