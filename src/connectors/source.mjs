/** Base contract for source connectors. Implementations return normalized metadata records. */
export class SourceConnector {
  constructor(name) {
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('connector name is required');
    this.name = name.trim();
  }

  async search(_options = {}) {
    throw new Error(`${this.name} must implement search()`);
  }
}
