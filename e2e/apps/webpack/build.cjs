const webpack = require('webpack');
const { TasalioWebpackPlugin } = require('@tasalio/cli/webpack');

webpack(
  {
    mode: 'production',
    context: __dirname,
    entry: './src/index.js',
    devtool: 'hidden-source-map',
    output: { path: `${__dirname}/dist`, clean: true },
    plugins: [new TasalioWebpackPlugin({ strict: true })],
  },
  (error, stats) => {
    if (error || stats.hasErrors()) {
      console.error(error ?? stats.toString('errors-only'));
      process.exit(1);
    }
  },
);
