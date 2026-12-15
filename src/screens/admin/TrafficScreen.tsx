import { useFocusEffect, useNavigation } from '@react-navigation/native';
import React, { useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { BarChart } from '../../components/BarChart';
import { Icon } from '../../components/Icon';
import { Body, Button, Card, Label, Screen } from '../../components/ui';
import { api, Traffic, tz } from '../../lib/api';
import { addDays, dateLong, parseDate, toISODate } from '../../lib/format';
import { colors, fonts } from '../../theme';

const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const hh = (h: number) => `${String(h).padStart(2, '0')}:00`;
const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

// Afluencia del gym: cuánta gente entra y a qué hora, en vivo y con historial
export default function TrafficScreen() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const navigation = useNavigation<any>();
  const [date, setDate] = useState<string | null>(null); // null = hoy
  const [d, setD] = useState<Traffic | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setD(await api<Traffic>(`/api/admin/traffic?tz=${tz()}${date ? `&date=${date}` : ''}`));
    } catch {}
  }, [date]);

  useFocusEffect(
    useCallback(() => {
      load();
      if (date) return; // un día pasado no cambia
      const t = setInterval(load, 30000);
      return () => clearInterval(t);
    }, [load, date]),
  );

  const move = (days: number) => {
    if (!d) return;
    const next = toISODate(addDays(parseDate(d.date), days));
    setDate(next >= d.today ? null : next);
  };

  // Horas a mostrar: de 5:00 a 23:00, ampliando si hubo entradas fuera de ese rango
  let first = 5;
  let last = 23;
  d?.hourly.forEach((n, h) => {
    if (n > 0) {
      first = Math.min(first, h);
      last = Math.max(last, h);
    }
  });
  const hours = Array.from({ length: last - first + 1 }, (_, i) => first + i);

  const occ = d?.occupancy.filter((o) => o.minute >= first * 60) ?? [];
  const weekday = d ? DAYS[parseDate(d.date).getDay()] : '';

  return (
    <Screen
      padBottom={40}
      refreshing={refreshing}
      onRefresh={async () => {
        setRefreshing(true);
        await load();
        setRefreshing(false);
      }}
    >
      <View style={st.nav}>
        <Pressable onPress={() => move(-1)} style={st.navBtn} accessibilityRole="button" accessibilityLabel="Día anterior">
          <Icon name="back" size={20} color={colors.text} strokeWidth={2} />
        </Pressable>
        <View style={{ flex: 1, alignItems: 'center', gap: 2 }}>
          <Text style={st.navTitle}>{d ? (d.is_today ? 'Hoy' : dateLong(d.date)) : '…'}</Text>
          {d?.is_today ? (
            <View style={st.live}>
              <View style={st.liveDot} />
              <Text style={st.liveText}>EN VIVO · se actualiza cada 30 s</Text>
            </View>
          ) : (
            <Text style={st.small}>{weekday}</Text>
          )}
        </View>
        <Pressable
          onPress={() => move(1)}
          disabled={!d || d.is_today}
          style={[st.navBtn, (!d || d.is_today) && { opacity: 0.3 }]}
          accessibilityRole="button"
          accessibilityLabel="Día siguiente"
        >
          <Icon name="chevron" size={20} color={colors.text} strokeWidth={2} />
        </Pressable>
      </View>

      {d ? (
        <>
          <View style={st.grid}>
            {[
              { n: String(d.total_entries), l: 'Entradas' },
              { n: String(d.unique_people), l: 'Personas distintas' },
              { n: d.is_today ? String(d.now_inside ?? 0) : String(d.max_occupancy.n), l: d.is_today ? 'Dentro ahora' : 'Máximo a la vez' },
              { n: d.peak_hour != null ? hh(d.peak_hour) : '–', l: 'Hora con más entradas' },
            ].map((x) => (
              <View key={x.l} style={st.tile}>
                <Text style={st.tileNum}>{x.n}</Text>
                <Text style={st.small}>{x.l}</Text>
              </View>
            ))}
          </View>

          <Card>
            <Label style={{ color: colors.accent }}>ENTRADAS POR HORA</Label>
            <BarChart
              values={hours.map((h) => d.hourly[h])}
              labels={hours.map((h) => (h % 3 === 0 ? `${h}h` : ''))}
              highlight={d.peak_hour != null ? d.peak_hour - first : null}
              average={d.avg_hourly ? hours.map((h) => d.avg_hourly![h]) : null}
              showValues
              accessibilityLabel="Entradas por hora"
            />
            <Body style={{ color: colors.muted, fontSize: 12 }}>
              {d.avg_hourly
                ? `La línea blanca es el promedio de los ${weekday} anteriores (${d.weeks_in_avg} ${d.weeks_in_avg === 1 ? 'semana' : 'semanas'}).`
                : 'Cuando haya más semanas de datos verás aquí el promedio de este día.'}
            </Body>
          </Card>

          <Card>
            <Label style={{ color: colors.accent }}>GENTE DENTRO DEL GYM</Label>
            <BarChart
              values={occ.map((o) => o.n)}
              labels={occ.map((o) => (o.minute % 180 === 0 ? `${o.minute / 60}h` : ''))}
              highlight={occ.findIndex((o) => o.minute === d.max_occupancy.minute && o.n === d.max_occupancy.n)}
              accessibilityLabel="Personas dentro del gym durante el día"
            />
            <Body style={{ color: colors.muted, fontSize: 12 }}>
              Cada entrada cuenta {d.stay_min} minutos dentro. Máximo del día: {d.max_occupancy.n}{' '}
              {d.max_occupancy.n === 1 ? 'persona' : 'personas'}
              {d.max_occupancy.n > 0 ? ` a las ${hhmm(d.max_occupancy.minute)}` : ''}
              {d.capacity ? ` (aforo ${d.capacity})` : ''}.
            </Body>
          </Card>

          <Card>
            <Label style={{ color: colors.accent }}>ÚLTIMOS 30 DÍAS</Label>
            <BarChart
              values={d.last30.map((x) => x.entries)}
              labels={d.last30.map((x, i) => (i % 7 === 0 || i === 29 ? String(parseDate(x.date).getDate()) : ''))}
              highlight={29}
              onPressBar={(i) => {
                const k = d.last30[i].date;
                setDate(k >= d.today ? null : k);
              }}
              accessibilityLabel="Entradas por día en los últimos 30 días"
            />
            <Body style={{ color: colors.muted, fontSize: 12 }}>
              Total: {d.last30.reduce((a, x) => a + x.entries, 0)} entradas. Toca una barra para ver ese día.
            </Body>
          </Card>

          <Button title="Descargar reporte (Excel o PDF)" icon="chart" variant="outline" onPress={() => navigation.navigate('Report')} />
        </>
      ) : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  nav: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  navBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navTitle: { fontFamily: fonts.stencil, fontSize: 24, color: colors.text },
  live: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.success },
  liveText: { fontFamily: fonts.semibold, fontSize: 11, color: colors.success },
  small: { fontFamily: fonts.regular, fontSize: 11, color: colors.muted },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  tile: {
    flexGrow: 1,
    flexBasis: '45%',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    padding: 14,
    gap: 2,
  },
  tileNum: { fontFamily: fonts.number, fontSize: 30, color: colors.accent },
});
