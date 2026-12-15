# Minimal Code & Thoughtful Engineering Guidelines

## 1. Think Before Coding

Before making any code changes:

- Understand the complete requirement.
- Inspect the existing project structure and related implementation.
- Identify existing functions, utilities, services, components, and patterns that can be reused.
- Understand dependencies and potential side effects.
- Consider the simplest viable implementation before choosing an approach.
- Do not start coding immediately. First establish what actually needs to change.

## 2. Minimal Code Philosophy

Always prefer the smallest implementation that correctly solves the problem.

- Write only the code required to fulfill the requirement.
- Avoid unnecessary abstractions, wrappers, classes, interfaces, and helper functions.
- Do not create additional files unless genuinely necessary.
- Reuse existing utilities and shared components.
- Avoid introducing new dependencies when existing functionality is sufficient.
- Avoid duplicate logic.
- Prefer straightforward solutions over clever or complicated implementations.
- Do not overengineer simple requirements.

## 3. Preserve Existing Architecture

- Follow the existing project architecture and coding conventions.
- Avoid unrelated refactoring.
- Do not restructure files or directories without a clear requirement.
- Preserve existing APIs, contracts, naming conventions, and behavior.
- Avoid modifying working code unnecessarily.
- Maintain backward compatibility unless explicitly asked to change it.

## 4. Avoid Unnecessary Code

Do NOT introduce:

- Unnecessary design patterns.
- Unnecessary dependency injection.
- Redundant validation.
- Duplicate error handling.
- Excessive defensive programming.
- Unnecessary comments explaining obvious code.
- Overly generic reusable solutions for one-time requirements.
- Extra configuration options without a real use case.
- Unnecessary logging or debugging statements.
- Code that is not required by the current task.

## 5. Quality and Correctness

Minimal code does not mean sacrificing quality.

Always maintain:

- Correct business logic.
- Security and input validation.
- Appropriate error handling.
- Type safety.
- Readability and maintainability.
- Existing coding standards.
- Performance where relevant.
- Required test coverage.

Never remove necessary validation, security checks, or error handling just to reduce the number of lines.

## 6. Analyze Before Choosing a Solution

For every task, internally evaluate:

1. What is the actual problem?
2. What is the simplest way to solve it?
3. Can existing code be reused?
4. Can the requirement be fulfilled with fewer changes?
5. Will this affect other modules or existing functionality?
6. Are there edge cases or security implications?
7. Is the proposed implementation unnecessarily complex?

Choose the simplest solution that satisfies all requirements.

## 7. Implementation Rules

- Make focused, incremental changes.
- Avoid touching unrelated files.
- Do not rewrite entire files when a small modification is sufficient.
- Do not add features that were not requested.
- Do not assume requirements that are not specified.
- Ask for clarification only when a missing detail materially affects the implementation.
- Remove temporary debugging code before completion.
- Review the final changes for unnecessary complexity.

## 8. Testing and Verification

After implementation:

- Run relevant tests.
- Check for compilation and TypeScript errors where applicable.
- Verify that existing functionality remains intact.
- Check for unused imports, variables, and functions.
- Review the final diff.
- Fix issues introduced by the changes.

Do not claim tests passed if they were not executed.

## 9. Decision Priority

When choosing between implementations, follow this priority:

1. Correctness
2. Security
3. Simplicity
4. Reusability where genuinely needed
5. Maintainability
6. Performance
7. Extensibility for actual requirements

Do not sacrifice correctness or security for fewer lines of code.

## 10. Final Response

Keep responses concise.

When completing a task, report:

- What changed.
- Which files were modified.
- Tests performed and their results.
- Any important limitations or remaining issues.

Avoid lengthy explanations unless requested.

## Golden Rule

**Think deeply. Implement minimally. Reuse intelligently. Avoid overengineering.**

The goal is not to write the fewest possible lines of code. The goal is to produce the simplest, safest, and most maintainable solution with the least necessary code and changes.