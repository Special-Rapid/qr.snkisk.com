# QR Scan Mobile

iPhoneとAndroidで動くQR／バーコードスキャナーです。カメラ画像は端末内で解析し、URLは確認後にだけ開きます。

## 開発

```sh
npm install
npm run check
./scripts/build_and_run.sh
```

Expo Goで表示されたQRコードを読み取ると、iOS／Androidの実機で起動できます。直接起動する場合は `--ios` または `--android` を渡してください。

## EASビルド

`eas.json` にdevelopment／preview／productionプロファイルを用意しています。Expoへログイン後、次のコマンドでビルドできます。

```sh
npx eas-cli@latest build --platform ios --profile production
npx eas-cli@latest build --platform android --profile production
```

初回のEASプロジェクト初期化、Apple Developer・Google Play Consoleの資格情報、ストア提出情報はユーザー所有のアカウントで設定してください。

### GitHub PRからのpreview build

Expo GitHub Appをこのrepositoryへ接続し、base directoryを`apps/mobile`にすると、PRへ`eas-build-android:preview`を付けてAndroid internal previewを作れます。通常のpushではmobile buildを作りません。iOSまたは両方をPR labelで起動する場合は、先に各platformの成功済みEAS buildと`preview.ios.image`を用意したうえで、`eas-build-ios:preview`または`eas-build-all:preview`を使います。

## 双方向端末連携

[Issue #7](https://github.com/Special-Rapid/QRCodeExtension/issues/7)ではPC連携画面から「端末連携」を開き、Web/アプリを短期コードと双方確認で追加します。直接連携した端末だけが一覧に入り、保存した送信先へ読み取り結果を送ります。未保存時は既存v1のスマホfanoutを保持し、空の選択を保存した場合は自動送信しません。受信は前景で行い、全画面から受信bannerを開けます。背景OS通知は未実装です。

SecureStoreの既存identityを再利用します。新しい連携の際に発行される端末credentialは機能内の認証情報で、production secret/configurationの新設ではありません。宛先設定と不確定な送信1件のretry ID/内容をSecureStoreへ保存し、成功時に削除します。pendingの有効期限は10分、次の読取時に期限・内容を確認し、別の送信に置換します。受信内容は最大100件・10分のメモリだけです。

API/schemaは追加型で旧clientの送信APIを保持します。本番migration、実機compatibility、native背景通知、store配布とserver enforced maintenance/update control planeは未確認です。Draftのlocal検証をrelease-readyと扱いません。System/Light/Dark、保存した日本語/英語とOS fallbackは既存PreferencesProviderに従い、端末画面の切替でinput/selectionを保持します。

## ESLint設定の型検査とJS例外

`eslint.config.js` はExpo CLIの既存flat-config検出（JS/MJS/CJS）を保つためJavaScriptの編集元として残します。現在のlocked ESLintでTS設定を直接読む経路は追加loaderまたはnative TS用flagが必要です。TSへrenameして別のセットアップ経路を起動する変更は混ぜず、新しい依存・flag・生成builderも追加しません。

この設定を `tsconfig.eslint.json` のstrict `checkJs` / `noEmit`で型検査します。`npm run typecheck:eslint-config` が設定単体、`npm run typecheck` がappと設定の検査です。`npm run lint` は従来のExpo入口で同じ設定を読みます。配列の順序・ignore・rule・runtime実行は保持します。JSDocはESLintの実API型とlocked Expo flat-configの配列API範囲を表し、未知データのruntime validationを追加するものではありません。生成物ではないため設定自体を編集し、MJS/CJSの再生成は不要です。

`config-types/eslint-config-expo.d.ts` は、型宣言を同梱しないlocked `eslint-config-expo/flat` が返す設定配列だけを宣言します。ESLint本体の設定型を使い、vendorの内部実装全体や未知のJSONの安全性を保証しません。

## 契約テストの型検査

`test/*.test.mts` の既存3テストを `tsconfig.test.json` のstrict検査へ含めます。Node用の型環境はアプリのExpo設定から分けます。固定repoファイルを読むpathをstringで表し、既存の10回帰とassertionを保持します。Node.js 22.18以降で `npm run check` を実行してください。これらのソース契約テストは、実機のカメラ・Share Sheet・Control Center・Quick Settingsの受入確認とは別です。


## 依存セキュリティ互換patch

SDK57のExpo Routerと`query-string@7.1.3`を維持し、`decode-uri-component@0.5.0`のESM defaultを同期CJSから利用する。正常なpercent encodingは長さを制限せずnative decoderで処理する。不正encodingの復旧はplusを空白へ変換した後、component全体をupstreamへ渡し、65,536文字を超える不正componentは`URIError`で拒否する。これはquery値およびfragment単位の契約で、Router全体の入力長制限ではない。

`node-forge@1.4.0`のRSA DigestAlgorithm厳格化、`braces@3.0.3`のcontainer深度128制限も、[hash固定patch](scripts/security-patches/README.md)で適用する。`npm ci`のpostinstallと回帰テストが必要。公式修正版がない2件のversion警告は残り、runtime修正を警告解消と混同しない。Android実機・Store配布の検証は含まない。
