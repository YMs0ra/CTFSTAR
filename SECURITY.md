# Security Policy

## Scope

This repository is a local operator tool and may create or reference local runtime data.

Examples:

- `.black_star/`
- `workspaces/`
- local transcripts
- task memory files

These files may contain sensitive information and must not be committed or published.

## Sensitive Data Rules

Never publish:

- real targets
- real tokens
- real session transcripts
- memory files from active workspaces
- runtime state from `.black_star/`

## Reporting Security Issues

If you discover a security issue in the code itself:

- prefer private reporting
- do not open a public issue with exploit details
- avoid posting secrets, transcripts, or target data

If GitHub private vulnerability reporting is enabled for your fork, use that.

Otherwise, contact the maintainer privately before public disclosure.

## Out of Scope

The maintainer is not responsible for:

- private research content stored by users
- third-party targets analyzed with this tool
- secrets committed by downstream forks against this policy

## Hardening Guidance For Forks

If you fork this project for public use, review:

- local runtime directory handling
- transcript retention
- session lifecycle and recovery logic
- any macOS automation surface such as Terminal / AppleScript integration
