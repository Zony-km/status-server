import type { DockerContainer, DockerStats } from "./types.js";

/**
 * Minimal Docker Engine API client over HTTP.
 * In production it talks to the socket proxy (http://docker-proxy:2375), never to the raw socket:
 * the proxy only lets through the two GET routes this class uses.
 */
export class DockerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly timeoutMs = 4000,
  ) {}

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`Docker API ${path} -> HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  /** All containers, including stopped ones. */
  listContainers(): Promise<DockerContainer[]> {
    return this.get<DockerContainer[]>("/containers/json?all=true");
  }

  /**
   * One snapshot of a container's resource usage.
   * one-shot=true answers immediately instead of waiting ~1 s to compute CPU deltas:
   * we compute them ourselves between our own polls.
   */
  stats(id: string): Promise<DockerStats> {
    return this.get<DockerStats>(`/containers/${encodeURIComponent(id)}/stats?stream=false&one-shot=true`);
  }
}
