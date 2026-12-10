# G2_FieldWorker
Even G2 グラスで利用できるプラグインアプリ。「FieldWorker」は、G2グラスを野外活動者のためのヘッドアップディスプレイに変更します。

## 機能
- 日付と曜日表示
- 秒刻みのリアルタイム時刻
- 自由なメモ帳、買い物から当日のプラン、訪問先までなんでも
- 速度表示
- 地図表示、ナビゲーションはできません

## 免責事項
- データは保持されますが、予期せぬ問題やアップデートでデータが消失するおそれがあります
- 速度はGPSに基づいた参考です
- 運転中の使用はしないでください

## ベストプラクティス
- 速度イメージは起動時に作成、キャッシュされ、低負荷で高速な描画に寄与します
- 地図はローカルストレージへ永続的に保管されます。APIへの過度なリクエストを削減しますが、データ容量が比較的大きめです
- 描画は遅延を利用し、多重送信、送信詰まりを避けます

## プライバシー
- メモや地図キャッシュは端末内のストレージに保存され、外部へ送信しません
- 位置情報と速度は画面表示および周辺道路の取得にのみ使い、開発者サーバーへ送信しません

## License
- **Source Code**: Licensed under the [MIT License](./LICENSE).
- **Map Data**: Road geometry data is retrieved via the Overpass API from [OpenStreetMap](https://www.openstreetmap.org/copyright). Map data is © OpenStreetMap contributors, available under the [Open Database License (ODbL)](https://www.openstreetmap.org/copyright).
