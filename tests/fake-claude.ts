// 録音開始前の確認（--restrictedへの対応とログイン状態）に通る偽のclaude。要約の呼び出しでは何もしない。
export const READY_CLAUDE_SCRIPT = `#!/bin/sh
case "$1" in
  --help) echo "  --restricted";;
  auth) echo '{"loggedIn":true}';;
esac
exit 0
`;
