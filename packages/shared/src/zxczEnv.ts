import * as Config from "effect/Config";
import * as Option from "effect/Option";

export type EnvRecord = Readonly<Record<string, string | undefined>>;

export const zxczEnvName = <Suffix extends string>(suffix: Suffix): `ZXCZ_${Suffix}` =>
  `ZXCZ_${suffix}`;

export const legacyT3CodeEnvName = <Suffix extends string>(suffix: Suffix): `T3CODE_${Suffix}` =>
  `T3CODE_${suffix}`;

/** Prefer a nonblank zxcz setting without trimming significant characters from either value. */
export function preferredZxczEnvValue(
  current: string | undefined,
  legacy: string | undefined,
): string | undefined {
  if (current !== undefined && current.trim() !== "") return current;
  if (legacy !== undefined && legacy.trim() !== "") return legacy;
  return undefined;
}

export function readZxczEnvName(
  env: EnvRecord,
  zxczName: string,
  legacyName: string,
): string | undefined {
  return preferredZxczEnvValue(env[zxczName], env[legacyName]);
}

export function readZxczEnv(env: EnvRecord, suffix: string): string | undefined {
  return readZxczEnvName(env, zxczEnvName(suffix), legacyT3CodeEnvName(suffix));
}

/** Blank values count as unset; a nonblank key is parsed directly so invalid values fail. */
export function zxczConfigName<A>(
  zxczName: string,
  legacyName: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<A> {
  return Config.all([
    Config.String(zxczName).pipe(Config.option),
    Config.String(legacyName).pipe(Config.option),
  ]).pipe(
    Config.flatMap(([zxcz, legacy]) => {
      if (Option.isSome(zxcz) && zxcz.value.trim() !== "") return makeConfig(zxczName);
      if (Option.isSome(legacy) && legacy.value.trim() !== "") return makeConfig(legacyName);
      if (Option.isNone(zxcz)) return makeConfig(zxczName);
      if (Option.isNone(legacy)) return makeConfig(legacyName);
      return Config.nested(makeConfig(zxczName), "__zxcz_unset__");
    }),
  );
}

export const zxczConfig = <A>(
  suffix: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<A> => zxczConfigName(zxczEnvName(suffix), legacyT3CodeEnvName(suffix), makeConfig);

export const optionalZxczConfigName = <A>(
  zxczName: string,
  legacyName: string,
  makeConfig: (name: string) => Config.Config<A>,
): Config.Config<Option.Option<A>> =>
  zxczConfigName(zxczName, legacyName, makeConfig).pipe(Config.option);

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
  const legacyName = legacyT3CodeEnvName(suffix);
  return Config.all([
    Config.String(zxczName).pipe(Config.option),
    Config.String(legacyName).pipe(Config.option),
  ]).pipe(
    Config.flatMap(([zxcz, legacy]) => {
      if (Option.isSome(zxcz) && zxcz.value.trim() !== "") {
        return makeConfig(zxczName).pipe(
          Config.map((value) => Option.some({ value, variable: zxczName })),
        );
      }
      if (Option.isSome(legacy) && legacy.value.trim() !== "") {
        return makeConfig(legacyName).pipe(
          Config.map((value) => Option.some({ value, variable: legacyName })),
        );
      }
      return Config.succeed(Option.none());
    }),
  );
}
