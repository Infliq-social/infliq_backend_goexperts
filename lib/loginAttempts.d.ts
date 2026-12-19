export function createLoginGuard(options?: { max?: number; lockMs?: number }): {
  assert(key: string, now?: number): void;
  failure(key: string, now?: number): void;
  success(key: string): void;
};
