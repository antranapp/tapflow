# Tapflow architecture

## Executive overview

```mermaid
flowchart LR
    Team["Product, design, and QA teams"] --> Browser["Web browser"]
    Browser <-->|"Test the app and see it live"| Relay["Tapflow relay"]
    Builds["Development team"] -->|"Publishes test builds"| Relay
    Relay <--> IOS["iOS host<br/>Runs the iPhone simulator"]
    Relay <--> Android["Android host<br/>Runs the Android emulator"]
```

Teams open Tapflow in a browser, choose an app build, and use it on a shared simulator or emulator. The relay connects everyone to the right device. The iOS host needs a Mac, and the relay can run on Linux or a Mac.

## System components

The relay can run on Linux or macOS, including in Docker on a Linux server or NAS. It serves the browser dashboard, manages QA sessions, stores builds and routes commands and live streams. For iOS, the agent and simulator run together on an Apple silicon Mac with Xcode and an installed iOS Simulator runtime. For Android, the agent runs alongside the emulator and needs the Android SDK and an Android Virtual Device (AVD). [Host requirements](docs/operate/requirements.md) · [Deployment options](docs/operate/deployment.md)

```mermaid
flowchart LR
    Tester["Tester"] --> Browser["Browser<br/>Tapflow dashboard"]
    CI["CI or developer"]

    subgraph RelayHost["Relay host · Linux or macOS"]
        Relay["Tapflow relay<br/>Dashboard, API, session routing"]
        Storage[("SQLite and files<br/>Accounts, builds, run records")]
        Relay <--> Storage
    end

    subgraph IOSHost["iOS device host · Apple silicon Mac"]
        IOSAgent["Tapflow iOS agent"]
        Simulator["iOS Simulator<br/>App under test"]
        IOSAgent -->|"Boot, install, launch, input"| Simulator
        Simulator -->|"Screen output"| IOSAgent
    end

    subgraph AndroidHost["Android device host · Android SDK + AVD"]
        AndroidAgent["Tapflow Android agent"]
        Emulator["Android Emulator<br/>App under test"]
        AndroidAgent -->|"Boot, install, launch, input"| Emulator
        Emulator -->|"Screen via gRPC or scrcpy"| AndroidAgent
    end

    Browser <-->|"HTTP(S) dashboard and API<br/>WebSocket controls and screen"| Relay
    CI -->|"Upload an iOS simulator build or Android APK"| Relay
    IOSAgent <-->|"Control and media WebSockets"| Relay
    AndroidAgent <-->|"Control and media WebSockets"| Relay
```

Both agents open outbound WebSocket connections to the relay. The relay sends commands back over those connections. An agent connecting from a separate machine authenticates with an agent-scoped token. Several device hosts can share one relay, or one Mac can run the relay and both platform agents with `tapflow start`. [Agent connections](docs/operate/agents.md) · [Deployment options](docs/operate/deployment.md)

## Browser QA control flow

Each QA session targets one device. The relay routes browser commands to the agent that owns that device. The agent runs the platform-specific commands and streams the screen back through the relay.

```mermaid
sequenceDiagram
    participant B as Tester browser
    participant R as Relay
    participant A as Selected platform agent
    participant D as Selected simulator or emulator

    A->>R: Connect outbound and register available devices
    B->>R: Sign in and start a QA session on an iOS or Android device
    B->>R: Request device boot
    R->>A: Route the boot request to the device agent

    alt iOS session
        A->>D: Boot iOS Simulator using Xcode tooling
    else Android session
        A->>D: Start the Android Virtual Device
    end

    opt Tester selected an uploaded build
        B->>R: Request app install
        R->>A: Send install request with a build download ticket
        opt Agent downloads the build
            A->>R: Fetch build over HTTP(S)
            R-->>A: Return build bytes
        end
        A->>D: Install app
        B->>R: Request app launch
        R->>A: Forward launch request
        A->>D: Launch app
    end

    par Controls
        B->>R: Send taps, swipes, or keystrokes
        R->>A: Forward input for the session
        A->>D: Apply input to the device
    and Live screen
        D-->>A: Produce screen frames
        A-->>R: Send encoded frames over the stream WebSocket
        R-->>B: Forward frames for display
    end
```

The iOS agent uses Xcode's `simctl` for simulator lifecycle and app operations. The Android agent uses the emulator launcher and `adb`, with gRPC capture and a scrcpy fallback for the screen stream. Screen frames continue to arrive while the tester is idle. [iOS agent](packages/ios-agent/src/IOSAgent.ts) · [Android agent](packages/android-agent/src/AndroidAgent.ts) · [Relay](packages/relay/src/RelayServer.ts)
