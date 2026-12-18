// Process sitting atop each of the scheduled tasks; Depending on which events are encountered,
// triggers the appropriate task to run immediately. The tasks decide what to do with the provided events.

const { C } = require('../constants/runtime-constants');
const AlchemyUtil = require('../datasources/alchemy');
const Beanstalk = require('../datasources/contracts/upgradeable/beanstalk');
const SeasonService = require('../service/season-service');
const Discord = require('../utils/discord');
const Log = require('../utils/logging');
const DepositsTask = require('./tasks/deposits');
const InflowsTask = require('./tasks/inflows');
const TractorTask = require('./tasks/tractor');

// These events will be listened for, and the corresponding tasks notified when encountered.
const EVENT_TASKS = {
  Sunrise: [DepositsTask, InflowsTask, TractorTask],
  PublishRequisition: [TractorTask],
  CancelBlueprint: [TractorTask],
  Tractor: [TractorTask],
  AddDeposit: [DepositsTask, InflowsTask, TractorTask],
  RemoveDeposit: [DepositsTask, InflowsTask, TractorTask],
  RemoveDeposits: [DepositsTask, InflowsTask, TractorTask],
  StalkBalanceChanged: [DepositsTask],
  Sow: [InflowsTask],
  Harvest: [InflowsTask],
  PodListingFilled: [InflowsTask],
  PodOrderFilled: [InflowsTask],
  Plant: [InflowsTask],
  Convert: [InflowsTask],
  ClaimPlenty: [InflowsTask]
};

class WebsocketTaskTrigger {
  static async listen(c = C()) {
    if (!c.WS) {
      Log.info(`Websocket unavailable for chain ${c.CHAIN}; skipping live event listener.`);
      return;
    }

    const alchemy = AlchemyUtil.alchemyForChain?.(c.CHAIN);
    if (typeof alchemy?.config?.getWebSocketProvider === 'function') {
      const wsProvider = await alchemy.config.getWebSocketProvider();
      let wsErrorAlerted = false;
      const onWsError = (err) => {
        const message = err?.message ?? err?.error?.message ?? (typeof err === 'string' ? err : err?.type ?? String(err));
        Log.info(`Websocket provider error on chain ${c.CHAIN}:`, err);
        if (!wsErrorAlerted && typeof Discord.sendWebhookMessage === 'function') {
          wsErrorAlerted = true;
          Promise.resolve()
            .then(() => Discord.sendWebhookMessage(`Websocket connection error on chain ${c.CHAIN}: ${message}`))
            .catch(() => {});
        }
      };
      const onWsOpen = () => {
        wsErrorAlerted = false;
      };
      const socket = wsProvider?._websocket;
      if (typeof socket?.addEventListener === 'function') {
        socket.addEventListener('error', onWsError);
        socket.addEventListener('down', () => onWsError('WebSocket connection down'));
        socket.addEventListener('open', onWsOpen);
        socket.addEventListener('reopen', onWsOpen);
      } else if (typeof socket?.on === 'function') {
        socket.on('error', onWsError);
        socket.on('open', onWsOpen);
      }
    }

    const interfaces = Beanstalk.getAllInterfaces(c);

    const topics = [];
    const ifaceMap = {};
    for (const eventName in EVENT_TASKS) {
      for (const iface of interfaces) {
        const topicHash = iface.getEventTopic(eventName);
        if (topicHash) {
          topics.push(topicHash);
          // If multiple interfaces have the same name/topicHash mapping, doesn't matter which interface is used.
          ifaceMap[topicHash] = iface;
        }
      }
    }

    Log.info(`Websocket activated for task events`);

    c.WS.on(
      {
        address: [c.BEANSTALK],
        topics: [topics]
      },
      async (log) => {
        const parsedLog = ifaceMap[log.topics[0]].parseLog(log);
        parsedLog.rawLog = log;

        if (parsedLog.name === 'Sunrise') {
          await SeasonService.handleSunrise(parsedLog);
        }

        Log.info(`encountered ${parsedLog.name} log in txn: ${log.transactionHash}`);
        for (const task of EVENT_TASKS[parsedLog.name]) {
          if (task.isCaughtUp()) {
            task.handleLiveEvent(parsedLog);
          }
        }

        if (log.removed) {
          // If this occurs in practice, we may need to start handling it if the underlying task executors
          // are not reorg-resistant.
          if (typeof Discord.sendWebhookMessage === 'function') {
            Discord.sendWebhookMessage(
              `Chain reorg encountered at block ${log.blockNumber}? ${parsedLog.name} log was removed (${log.transactionHash})`
            );
          }
        }
      }
    );
  }
}
module.exports = WebsocketTaskTrigger;
