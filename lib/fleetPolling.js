'use strict';

const RETRY_DELAY = 15 * 60 * 1000;

// Energy history URLs include a moving end date on every poll.
function endpoint(url) {
  return url.split('&end_date=')[0];
}

/**
 * A 401 always ends the current poll. After renewal, visit other products
 * first so that a single inaccessible product cannot starve the whole account.
 * A second rejection on fresh credentials puts only that product on cooldown.
 */
class FleetPollOrder {
  constructor() {
    this.rejected = new Map();
  }

  reject(id, url) {
    const repeated = this.rejected.has(id);
    this.rejected.set(id, { url: endpoint(url), retryAt: repeated ? Date.now() + RETRY_DELAY : 0 });
    return repeated;
  }

  accept(id, url) {
    // A successful status check is not a recovery of a rejected data request.
    if (this.rejected.get(id)?.url === endpoint(url)) this.rejected.delete(id);
  }

  select(products, target) {
    if (target) {
      // Recheck identity after the command delay, including site remapping.
      return products.filter(product => product.id === target.id && product.type === target.type &&
        product.energy_site_id === target.energy_site_id);
    }
    if (!this.rejected.size) return products;
    const ready = [];
    const retry = [];
    for (const product of products) {
      const rejection = this.rejected.get(product.id);
      if (!rejection) ready.push(product);
      else if (Date.now() >= rejection.retryAt) retry.push(product);
    }
    return ready.concat(retry);
  }
}

module.exports = FleetPollOrder;
