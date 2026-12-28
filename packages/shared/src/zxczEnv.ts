import * as Config from "effect/Config";
import * as Option from "effect/Option";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export const zxczEnvName = <Suffix extends string>(suffix: Suffix): `ZXCZ_${Suffix}` =>
  `ZXCZ_${suffix}`;

/** Return a nonblank value without trimming significant characters. */
function nonBlankEnvValue(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

export function readZxczEnv(env: EnvRecord, suffix: string): string | undefined {
  return nonBlankEnvValue(env[zxczEnvName(suffix)]);
}

/** Blank values count as unset; a nonblank key is parsed directly so invalid values fail. */
function zxczConfigName<A>(
  zxczName: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<A> {
  return Config.String(zxczName).pipe(
    Config.option,
    Config.flatMap((zxcz) => {
      if (Option.isSome(zxcz) && zxcz.value.trim() !== "") return makeConfig(zxczName);
      if (Option.isNone(zxcz)) return makeConfig(zxczName);
      return Config.nested(makeConfig(zxczName), "__zxcz_unset__");
    }),
  );
}

export const zxczConfig = <A>(
  suffix: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<A> => zxczConfigName(zxczEnvName(suffix), makeConfig);

export const optionalZxczConfig = <A>(
  suffix: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<Option.Option<A>> => zxczConfig(suffix, makeConfig).pipe(Config.option);

export const zxczConfigWithDefault = <A>(
  suffix: string,
  makeConfig: (name: string) => Config.Config<A>,
  fallback: A,
): Config.Config<A> => zxczConfig(suffix, makeConfig).pipe(Config.withDefault(fallback));

export function optionalZxczConfigWithVariable<A>(
  suffix: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<Option.Option<{ readonly value: A; readonly variable: string }>> {
  const zxczName = zxczEnvName(suffix);
  return Config.String(zxczName).pipe(
    Config.option,
    Config.flatMap((zxcz) => {
      if (Option.isSome(zxcz) && zxcz.value.trim() !== "") {
        return makeConfig(zxczName).pipe(
          Config.map((value) => Option.some({ value, variable: zxczName })),
        );
      }
      return Config.succeed(Option.none());
    }),
  );
}
