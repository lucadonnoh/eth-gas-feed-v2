/**
 * Ethereum Block Ingestion Service
 * Real-time block streaming via WebSocket with automatic gap detection and backfill
 */

const { ethers } = require('ethers');
const { createJsonRpcWebSocket } = require('./lib/json-rpc-websocket');
const {
  log,
  testConnection,
  insertBlock,
  getLatestBlockNumber,
  cleanupOldBlocks,
  findGaps,
  closePool,
} = require('./lib');

// Track last successful block insert for heartbeat monitoring
let lastBlockTimestamp = Date.now();
let provider = null;
let rpcProvider = null;
let reconnectTimer = null;
let isConnecting = false;
let isShuttingDown = false;
let lastProcessedBlockNumber = null;
let isCheckingGaps = false;

function getEndpointHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

function getHttpRpcUrl(wsUrl) {
  if (process.env.HTTPS_ETH_RPC_URL) {
    return process.env.HTTPS_ETH_RPC_URL;
  }

  const url = new URL(wsUrl);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  return url.toString();
}

/**
 * Backfill missing blocks from RPC
 */
async function backfillMissingBlocks(fromBlock, toBlock) {
  const totalBlocks = toBlock - fromBlock + 1;
  log('info', 'Starting backfill', { fromBlock, toBlock, totalBlocks });

  const blockNumbers = [];
  for (let i = fromBlock; i <= toBlock; i++) {
    blockNumbers.push(i);
  }

  // Batch fetch blocks in chunks to avoid overwhelming RPC
  const chunkSize = 50;
  for (let i = 0; i < blockNumbers.length; i += chunkSize) {
    const chunk = blockNumbers.slice(i, i + chunkSize);
    log('info', 'Fetching block chunk', {
      chunkStart: chunk[0],
      chunkEnd: chunk[chunk.length - 1],
      progress: `${Math.min(i + chunkSize, blockNumbers.length)}/${blockNumbers.length}`
    });

    const blocks = await Promise.all(
      chunk.map(num => rpcProvider.getBlock(num).catch(err => {
        log('warn', 'Failed to fetch block', { blockNumber: num, error: err.message });
        return null;
      }))
    );

    for (const block of blocks) {
      if (block) {
        try {
          await insertBlock(block, { silent: true });
        } catch (err) {
          log('error', 'Failed to insert block', { blockNumber: block.number, error: err.message });
        }
      }
    }
  }

  log('info', 'Backfill completed', { totalBlocks });
}

/**
 * Check for and backfill all gaps in the database
 * @param {boolean} silent - If true, don't log "no gaps found" message
 */
async function detectAndBackfillGaps(silent = false) {
  // Prevent overlapping gap checks
  if (isCheckingGaps) {
    log('debug', 'Gap check already in progress, skipping');
    return;
  }

  isCheckingGaps = true;
  try {
    if (!silent) {
      log('info', 'Checking for gaps in database');
    }

    const gaps = await findGaps();

    if (gaps.length === 0) {
      if (!silent) {
        log('info', 'No gaps found in database');
      }
      return;
    }

    const totalMissing = gaps.reduce((sum, gap) => sum + Number(gap.missing_count), 0);
    log('info', 'Gaps detected', { gapCount: gaps.length, totalMissingBlocks: totalMissing });

    // Backfill each gap
    for (let i = 0; i < gaps.length; i++) {
      const gap = gaps[i];
      const fromBlock = Number(gap.after_block) + 1;
      const toBlock = Number(gap.before_block) - 1;

      log('info', 'Backfilling gap', {
        gapNumber: i + 1,
        totalGaps: gaps.length,
        fromBlock,
        toBlock,
        missingCount: gap.missing_count
      });

      await backfillMissingBlocks(fromBlock, toBlock);
    }

    log('info', 'All gaps backfilled successfully', { totalGaps: gaps.length, totalMissing });
  } catch (err) {
    log('error', 'Failed to detect/backfill gaps', { error: err.message });
  } finally {
    isCheckingGaps = false;
  }
}

/**
 * Start periodic gap detection (runs every 10 minutes)
 */
function startPeriodicGapCheck() {
  const TEN_MINUTES = 10 * 60 * 1000;

  setInterval(async () => {
    log('info', 'Running periodic gap check');
    await detectAndBackfillGaps(true); // silent mode - only log if gaps found
  }, TEN_MINUTES);

  log('info', 'Periodic gap check scheduled (every 10 minutes)');
}

function scheduleWebSocketReconnect() {
  if (reconnectTimer || isShuttingDown) {
    return;
  }

  log('info', 'Scheduling WebSocket reconnection in 5 seconds');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectWebSocket();
  }, 5000);
}

/**
 * Setup a WebSocket used only for new-block subscriptions.
 */
function setupWebSocketConnection() {
  const wsUrl = process.env.ETH_WS_RPC_URL || 'wss://ethereum-rpc.publicnode.com';
  log('info', 'Connecting to WebSocket', { host: getEndpointHost(wsUrl) });

  const newProvider = new ethers.WebSocketProvider(() => createJsonRpcWebSocket(
    wsUrl,
    (message) => {
      log('warn', 'Received non-JSON WebSocket message; reconnecting', {
        preview: message.replace(/\s+/g, ' ').slice(0, 160),
      });
    }
  ));

  // WebSocket error handlers
  newProvider.websocket.on('error', (error) => {
    log('error', 'WebSocket error', { error: error.message });
  });

  newProvider.websocket.on('close', (code, reason) => {
    if (provider !== newProvider || isShuttingDown) {
      return;
    }

    provider = null;
    log('warn', 'WebSocket closed', { code, reason: reason?.toString() || 'unknown' });
    newProvider.destroy().catch((error) => {
      log('warn', 'Failed to dispose closed WebSocket provider', { error: error.message });
    });
    scheduleWebSocketReconnect();
  });

  newProvider.websocket.on('open', () => {
    log('info', 'WebSocket connection established');
  });

  return newProvider;
}

async function processBlock(blockNumber) {
  try {
    log('info', 'New block received', { blockNumber });

    // Check for immediate gap: if we skipped blocks, backfill them
    if (lastProcessedBlockNumber !== null && blockNumber > lastProcessedBlockNumber + 1) {
      const missedCount = blockNumber - lastProcessedBlockNumber - 1;
      log('warn', 'Detected skipped blocks', {
        expected: lastProcessedBlockNumber + 1,
        received: blockNumber,
        missedCount
      });
      // Backfill the missed blocks in the background
      backfillMissingBlocks(lastProcessedBlockNumber + 1, blockNumber - 1).catch(err => {
        log('error', 'Failed to backfill skipped blocks', { error: err.message });
      });
    }

    const block = await rpcProvider.getBlock(blockNumber);
    if (block) {
      await insertBlock(block);
      lastBlockTimestamp = Date.now();
      lastProcessedBlockNumber = Math.max(lastProcessedBlockNumber ?? 0, blockNumber);
    }
  } catch (err) {
    log('error', 'Error processing block', { blockNumber, error: err.message });
  }
}

async function connectWebSocket() {
  if (isConnecting || provider || isShuttingDown) {
    return;
  }

  isConnecting = true;
  let newProvider = null;

  try {
    newProvider = setupWebSocketConnection();
    provider = newProvider;
    await newProvider.on('block', processBlock);

    // Catch up over HTTP after subscribing so blocks cannot be missed while reconnecting.
    const currentBlock = await rpcProvider.getBlockNumber();
    if (lastProcessedBlockNumber !== null && currentBlock > lastProcessedBlockNumber) {
      await backfillMissingBlocks(lastProcessedBlockNumber + 1, currentBlock);
      lastProcessedBlockNumber = currentBlock;
      lastBlockTimestamp = Date.now();
    }

    log('info', 'WebSocket subscription initialized');
  } catch (err) {
    log('error', 'Failed to initialize WebSocket subscription', { error: err.message });

    if (provider === newProvider) {
      provider = null;
    }
    if (newProvider) {
      await newProvider.destroy().catch(() => {});
    }
    scheduleWebSocketReconnect();
  } finally {
    isConnecting = false;
  }
}

/**
 * Heartbeat monitor: detect if we haven't processed blocks in 5 minutes
 */
function startHeartbeatMonitor() {
  setInterval(() => {
    const timeSinceLastBlock = Date.now() - lastBlockTimestamp;
    const minutesSinceLastBlock = Math.floor(timeSinceLastBlock / 60000);

    if (minutesSinceLastBlock >= 5) {
      log('error', 'Heartbeat failure: No blocks processed', {
        minutesSinceLastBlock,
        lastBlockTimestamp: new Date(lastBlockTimestamp).toISOString()
      });
      log('warn', 'Resetting WebSocket due to heartbeat failure');

      const staleProvider = provider;
      provider = null;
      lastBlockTimestamp = Date.now();
      if (staleProvider) {
        staleProvider.destroy().catch((error) => {
          log('warn', 'Failed to dispose stale WebSocket provider', { error: error.message });
        });
      }
      scheduleWebSocketReconnect();
    }
  }, 60000); // Check every minute
}

/**
 * Main entry point
 */
async function main() {
  log('info', 'Starting Ethereum block ingestion service');

  // Test database connection
  const connected = await testConnection();
  if (!connected) {
    log('error', 'Database connection failed');
    process.exit(1);
  }
  log('info', 'Database connected');

  // Use HTTP for request/response RPC traffic so backfills cannot overwhelm
  // the WebSocket that carries new-block subscriptions.
  const wsUrl = process.env.ETH_WS_RPC_URL || 'wss://ethereum-rpc.publicnode.com';
  const httpUrl = getHttpRpcUrl(wsUrl);
  log('info', 'Connecting to HTTP RPC', { host: getEndpointHost(httpUrl) });
  rpcProvider = new ethers.JsonRpcProvider(httpUrl);

  // Get latest block in database
  const lastDbBlock = await getLatestBlockNumber();
  if (lastDbBlock) {
    log('info', 'Latest block in database', { blockNumber: lastDbBlock });
  } else {
    log('info', 'No blocks in database yet');
  }

  // Get current chain block
  const currentBlock = await rpcProvider.getBlockNumber();
  log('info', 'Current chain block', { blockNumber: currentBlock });

  // Apply retention before looking for internal gaps. Retention removes a
  // contiguous time prefix and must not be interpreted as missing history.
  await cleanupOldBlocks('7 days');

  // Backfill recent blocks (limit to last 110 blocks)
  if (lastDbBlock) {
    const startBlock = Math.max(lastDbBlock + 1, currentBlock - 109);
    if (startBlock <= currentBlock) {
      await backfillMissingBlocks(startBlock, currentBlock);
    }
  } else {
    // Initial backfill - get last 110 blocks
    const startBlock = currentBlock - 109;
    await backfillMissingBlocks(startBlock, currentBlock);
  }

  // Recent catch-up turns any longer trailing outage into an internal gap,
  // which can now be detected and repaired inside the retention window.
  await detectAndBackfillGaps();

  // Initialize lastProcessedBlockNumber to current block after backfill
  lastProcessedBlockNumber = currentBlock;
  lastBlockTimestamp = Date.now();

  // Listen for new blocks and reconnect in-process on transport failures.
  await connectWebSocket();

  // Start heartbeat monitor
  startHeartbeatMonitor();
  log('info', 'Heartbeat monitor started');

  // Start periodic gap detection (every 10 minutes)
  startPeriodicGapCheck();

  // Cleanup old blocks every hour. Startup cleanup already ran before gap detection.
  setInterval(() => {
    cleanupOldBlocks('7 days').catch((error) => {
      log('error', 'Cleanup failed', { error: error.message });
    });
  }, 60 * 60 * 1000);

  // Handle graceful shutdown
  const shutdown = async (signal) => {
    log('info', `Received ${signal}, shutting down gracefully`);
    isShuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const activeProvider = provider;
    provider = null;
    if (activeProvider) {
      await activeProvider.destroy();
    }
    if (rpcProvider) {
      rpcProvider.destroy();
    }
    await closePool();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  log('info', 'Ingestion service running successfully');
}

main().catch((err) => {
  log('error', 'Fatal error in main', { error: err.message, stack: err.stack });
  process.exit(1);
});
