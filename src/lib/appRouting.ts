import { ENGINES, SETUP_PAGE_ENGINE_IDS, type SetupPageEngineId } from "../models/registry";

/** Studio, the Reader, the desktop Voice Library, and one desktop page per engine that has a setup page. */
export type AppPage = "studio" | "reader" | "voices" | SetupPageEngineId;

export const PAGE_TABS: Array<{ key: AppPage; label: string }> = [
  { key: "studio", label: "Studio" },
  { key: "reader", label: "Reader" },
  { key: "voices", label: "Voices" },
  ...SETUP_PAGE_ENGINE_IDS.map((id) => ({ key: id, label: ENGINES[id].setupPage.tabLabel })),
];

export function getPagePath(page: AppPage): string {
  return `/desktop/${page}`;
}

export function isSetupPage(page: AppPage): page is SetupPageEngineId {
  return (SETUP_PAGE_ENGINE_IDS as readonly AppPage[]).includes(page);
}

export function getPageFromPath(pathname: string): AppPage {
  const path = pathname.toLowerCase().replace(/\/+$/, "");
  return PAGE_TABS.find(({ key }) => getPagePath(key) === path)?.key ?? "studio";
}
