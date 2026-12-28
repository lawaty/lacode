# LaCode

LaCode is an OpenCode plugin that improves the reliability, economy, continuity, and observability of delegated agent work.

It is a reliability and control layer around OpenCode—not a generic autonomous coding platform. Its core responsibilities are model capacity, dispatch, worker lifecycle, project knowledge, and session experience.

## Documentation

The product and architecture are documented with [MkDocs](https://www.mkdocs.org/):

- [Documentation home](docs/index.md)
- [Product overview](docs/product/overview.md)
- [Architecture](docs/architecture/overview.md)
- [Bounded contexts](docs/architecture/contexts.md)
- [Domain model](docs/architecture/domain-model.md)
- [Use cases](docs/architecture/use-cases.md)
- [Contracts](docs/architecture/contracts.md)
- [Development method](docs/engineering/development.md)
- [Testing strategy](docs/engineering/testing.md)
- [Configuration](docs/engineering/configuration.md)
- [Quota-burn incident analysis](docs/architecture/incidents/quota-burn-2026-12-25.md)
- [Original quota-burn report](docs/architecture/incidents/quota-burn-source-report.md)

## Development direction

We work model-first and test-first: context boundaries → domain model and invariants → application use cases → contracts → infrastructure adapters → delivery surfaces. LaCode is a feature-first modular monolith: each bounded context owns its domain, application, and infrastructure adapters; there is no shared infrastructure layer. OpenCode-specific behavior stays inside the owning feature's adapter, while project knowledge remains portable.

See [retained capabilities](docs/capabilities/retained-capabilities.md) for behavior carried forward from the previous implementation.

## License

See [LICENSE](LICENSE).
