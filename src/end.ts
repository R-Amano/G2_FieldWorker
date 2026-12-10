import { waitForEvenAppBridge, OsEventTypeList } from '@evenrealities/even_hub_sdk'

void waitForEvenAppBridge().then((bridge) => {
  bridge.onEvenHubEvent((ev) => {
    const e = OsEventTypeList.DOUBLE_CLICK_EVENT
    if (ev.sysEvent?.eventType === e || ev.textEvent?.eventType === e) {
      void bridge.shutDownPageContainer(1)
    }
  })
})