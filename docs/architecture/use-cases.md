# Application workflow overview

LaCode's application workflows follow the product lifecycle rather than mirroring OpenCode APIs.

## Delegated work

Dispatch selects an eligible candidate, claims capacity, and attempts startup. It advances to another candidate only after a confirmed pre-start failure. Once work is handed off, Worker Lifecycle owns observation and recovery; LaCode does not blindly launch duplicate work.

## Worker lifecycle

Worker Lifecycle tracks progress and execution evidence, detects stalls and recurring actions or failures, and supports stopping and resuming the same worker identity.

## Model capacity and learning

Model Capacity builds a provider-diverse pool using quota topology, tracks slot availability and claims, and records model/provider/quota-bucket outcomes. Operational evidence is intended to improve future pool selection; adaptive selection remains a staged capability.

## Project knowledge and developer experience

Project Knowledge maintains validated project maps. Other workflow contexts expose notifications, controls, permissions, review, remote access, voice, and clipboard behavior.

Detailed steps, edge cases, and failure handling belong in the [use-case reference](../reference/use-cases.md).
