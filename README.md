# DuckDB Preview

A tiny VS Code extension for browsing local `.duckdb` files without modifying them.

- Open a `.duckdb` file in the Explorer; DuckDB Preview is the default editor for it.
- The editor provides separate alphabetical catalog, schema, and table lists for the current catalog's base tables.
- Select a table to see its first 100 rows. Struct columns are shredded into leaf columns (for example, `user.name.first`).

The database is opened in read-only mode. Values and identifiers are escaped before being shown or queried.

## Develop

```bash
npm install
npm run compile
npm test
```

## Preview in an Extension Development Host

Create the sample database and open the `demo` folder with this extension loaded:

```bash
npm run preview
```

In the new window, open `sample.duckdb` from the Explorer; it will open in DuckDB Preview.

You can also press **F5** from this project after running `npm run create-demo`.
