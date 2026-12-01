declare module 'autocannon' {
  export interface AutocannonOptions {
    url: string;
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    connections?: number;
    duration?: number;
    headers?: Record<string, string>;
    body?: string;
  }

  export interface AutocannonLatency {
    p50: number;
    p90: number;
    p97_5: number;
    p99: number;
    average: number;
  }

  export interface AutocannonResult {
    latency: AutocannonLatency;
    requests: { total: number; average: number };
    non2xx: number;
    errors: number;
  }

  export default function autocannon(options: AutocannonOptions): Promise<AutocannonResult>;
}
