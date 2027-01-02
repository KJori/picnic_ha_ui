/**
 * Picnic routes of the desk's own, served next to picnic-web's and in the same
 * form, for what picnic-web no longer offers but the desk's page still uses.
 *
 * GET /api/rsc-pages?pageId=category-tree-root: Picnic's category tree, the
 * aisles of the category tab. picnic-web served any RSC page there until
 * 89badd9 (29 Dec 2026), when its search page moved to /api/search/landing,
 * which gives the tree only to accounts that lack the app's newer search tab.
 * Picnic still serves the tree (picnic-api reads it in getCategoryTree), so
 * the desk asks for it itself, and for nothing but it.
 */
import type { NextRequest } from "next/server";

import { getRscPageContent } from "@/lib/core/picnic-client";
import { BadRequestError, handlePicnicRoute } from "@/lib/core/picnic-route";

import type { RouteEntry, RouteModule } from "./router";
import { VENDORED_ROUTES } from "./routes.generated";

export const CATEGORY_TREE_PAGE_ID = "category-tree-root";

const OPTIONS = { route: "/api/rsc-pages", error: "Failed to load the page. Please try again later." };

const rscPages: RouteModule = {
  GET(request: NextRequest) {
    return handlePicnicRoute(request, OPTIONS, async (client) => {
      const pageId = request.nextUrl.searchParams.get("pageId");
      if (pageId !== CATEGORY_TREE_PAGE_ID) throw new BadRequestError(`pageId must be ${CATEGORY_TREE_PAGE_ID}`);
      return getRscPageContent(client, pageId);
    });
  },
};

export const DESK_PICNIC_ROUTES: RouteEntry[] = [{ path: "rsc-pages", methods: ["GET"], module: rscPages }];

/** Everything the server answers under /api/ apart from /api/desk/. */
export const SERVED_ROUTES: RouteEntry[] = [...VENDORED_ROUTES, ...DESK_PICNIC_ROUTES];
