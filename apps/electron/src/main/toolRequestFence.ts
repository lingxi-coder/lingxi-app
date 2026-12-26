// Rust assigns the first 48 bits of UUIDv8 in enqueue order. Gaps are valid
// when a send is cancelled. UUIDv4 peers keep their exact lifetime fence.
export class ToolRequestFence {
  private sequence = 0;
  private readonly legacy = new Set<string>();

  accept(id: string): 'new' | 'duplicate' | 'full' {
    if (/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id)) {
      const next = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
      if (next <= this.sequence) return 'duplicate';
      this.sequence = next;
      return 'new';
    }
    if (this.legacy.has(id)) return 'duplicate';
    if (this.legacy.size >= 4096) return 'full';
    this.legacy.add(id);
    return 'new';
  }

  clear(): void { this.legacy.clear(); }
}
