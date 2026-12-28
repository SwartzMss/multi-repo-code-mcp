import type { SearchHit } from "../types.js";
import { LocalSearchBackend } from "./localBackend.js";
import { ZoektSearchBackend, type SearchOptions } from "./zoektBackend.js";

export class SearchService {
  private readonly mode: "zoekt" | "ripgrep" | "auto";
  private readonly zoekt: ZoektSearchBackend;
  private readonly local: LocalSearchBackend;

  constructor(
    mode: "zoekt" | "ripgrep" | "auto",
    zoekt: ZoektSearchBackend,
    local: LocalSearchBackend
  ) {
    this.mode = mode;
    this.zoekt = zoekt;
    this.local = local;
  }

  async search(options: SearchOptions): Promise<{ backend: string; hits: SearchHit[] }> {
    if (this.mode === "zoekt") {
      return { backend: "zoekt", hits: await this.zoekt.search(options) };
    }
    if (this.mode === "ripgrep") {
      return { backend: "local", hits: await this.local.search(options) };
    }

    // auto: prefer Zoekt if reachable, smoothly fall back to scoped local search
    if (await this.zoekt.isHealthy()) {
      return { backend: "zoekt", hits: await this.zoekt.search(options) };
    }
    return { backend: "local", hits: await this.local.search(options) };
  }
}
