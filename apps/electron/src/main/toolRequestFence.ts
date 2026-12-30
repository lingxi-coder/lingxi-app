// ToolRequestOrder in bridge-server stamps the first 48 bits in enqueue order.
// Each connection and tool has its own sequence. Cancelled sends may leave gaps.
const orderedUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export class ToolRequestFence {
  private sequence = 0;

  accept(id: unknown): boolean {
    if (typeof id !== 'string' || id.length !== 36 || !orderedUUID.test(id)) return false;
    const next = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    if (next <= this.sequence) return false;
    this.sequence = next;
    return true;
  }
}
