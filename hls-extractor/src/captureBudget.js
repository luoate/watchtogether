/**
 * Bounds how many playlist bodies the page capture reads and keeps,
 * and how large they may be in total.
 */
export class PlaylistCaptureBudget {
  constructor(maxBodies, maxBytesPerBody, maxTotalBytes) {
    this.maxBodies = maxBodies;
    this.maxBytesPerBody = maxBytesPerBody;
    this.maxTotalBytes = maxTotalBytes;
    this.count = 0;
    this.bytes = 0;
  }

  reserve(declaredLength) {
    const declared =
      Number.isFinite(declaredLength) && declaredLength > 0
        ? declaredLength
        : null;
    if (declared !== null && declared > this.maxBytesPerBody) {
      return null;
    }

    const reserved = declared ?? this.maxBytesPerBody;
    if (
      this.count >= this.maxBodies ||
      this.bytes + reserved > this.maxTotalBytes
    ) {
      return null;
    }

    this.count += 1;
    this.bytes += reserved;

    let settled = false;
    return {
      settle: (decodedBytes) => {
        if (settled) return false;
        settled = true;
        this.bytes -= reserved;
        if (
          decodedBytes === null ||
          decodedBytes > this.maxBytesPerBody ||
          this.bytes + decodedBytes > this.maxTotalBytes
        ) {
          this.count -= 1;
          return false;
        }
        this.bytes += decodedBytes;
        return true;
      },
    };
  }

  get usage() {
    return { count: this.count, bytes: this.bytes };
  }
}
