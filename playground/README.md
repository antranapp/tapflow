# playground

로컬 통합 테스트 환경. `workspace:*` 심링크로 패키지를 직접 참조하기 때문에 npm 배포 없이 최신 소스를 그대로 실행할 수 있다.

## 로컬 개발

> dev/test 커맨드는 **모노레포 루트에서** 실행한다. 이 패키지의 스크립트는 루트가 호출하는 구현(leaf)일 뿐, 여기서 직접 타이핑하지 않는다. 전체 목록은 루트 [CONTRIBUTING.md](../CONTRIBUTING.md#dev--test-commands) 참고.

```sh
# 루트에서
pnpm dev           # relay + dashboard + ios + android
pnpm dev:lean      # pnpm dev를 Lean mode로 (두 에이전트 모두)
pnpm dev:pool      # relay + ios + mock agents (시뮬레이터 없이 다중 기기 테스트)
pnpm dev:relay     # 단일 컴포넌트 (dev:ios / dev:android 도 동일)
```

## pre-release 검증 (외부 유저 경험 그대로)

dashboard를 빌드한 뒤 relay가 단독으로 서빙하는 방식 — 실제 설치 사용자가 겪는 경험과 동일하다.

```sh
# 루트에서
pnpm pre-release   # dashboard 빌드 → relay 기동
```

브라우저: `http://localhost:4000`

## fly.io 배포 (pre-release 테스트 베드)

`Dockerfile` + `fly.toml` + `server.js`는 relay를 fly.io에 배포해 **npm 배포 전** 실제 환경에서 검증하는 용도다.

`workspace:*` 참조 그대로 빌드하기 때문에 현재 소스 상태를 그대로 배포할 수 있다.

```sh
# 모노레포 루트에서 실행
fly deploy . --config playground/fly.toml
```

### 용도

- npm publish 전 버그 검증 (wss 프로토콜, API 동작 등)
- 네트워크 레이턴시 토폴로지 테스트

  | 구성 | 결과 |
  |------|------|
  | browser(로컬) → relay(fly.io) → agent(로컬) | 느림 — agent→relay가 인터넷 경유 |
  | browser(로컬) → relay(로컬 LAN) → agent(로컬) | 정상 |

  **결론**: relay는 반드시 agent와 같은 내부 네트워크에 있어야 한다. fly.io relay는 퀄리티 보장 불가.

### 주의

- `tapflow-relay-test.fly.dev`는 검증 전용 인스턴스다. 팀 운영 환경으로 사용하지 않는다.
- fly.io machine은 트래픽이 없으면 자동으로 중지된다 (`auto_stop_machines = 'stop'`).

## Unwrap 입력 회귀 테스트 (macOS)

입력이나 스트리밍을 변경한 PR은 머지 전에 해당 브랜치에서 이 스모크 테스트를 실행한다. 설치된 iOS 테스트 시뮬레이터의 UUID, iOS 18–26용 Unwrap ZIP, iOS 27용 Unwrap ZIP을 지정한다. ImageMagick과 영어 데이터가 설치된 Tesseract가 필요하다. 이미 부팅된 테스트용 시뮬레이터를 쓰면 준비 시간을 줄일 수 있다.

```sh
pnpm --filter @tapflowio/playground exec tsx --conditions=source unwrap-input-matrix.ts \
  --legacy /path/to/compatible/Unwrap.app.zip \
  --modern /path/to/current/Unwrap.app.zip \
  --device SIMULATOR_UUID \
  --device DUO_UUID@folded --device DUO_UUID@unfolded
```

별도의 로컬 릴레이에서 각 기기에 빌드를 설치하고 실행한 뒤 탭, 드래그, 키보드 입력과 홈 버튼을 순서대로 검사한다. 라이브 화면에서 결과를 확인하고 출력 디렉터리에 스크린샷, 빌드 해시, `results.json`을 남긴다. 실패한 항목이 있으면 종료 코드 `1`을 반환한다. Dashboard의 브라우저 렌더링과 Flow Capture 썸네일은 별도 테스트가 필요하다.
